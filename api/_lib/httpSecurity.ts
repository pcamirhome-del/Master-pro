import type { VercelRequest, VercelResponse } from '@vercel/node';

export const MAX_URL_LENGTH = 2048;
export const MAX_REQUEST_BODY_BYTES = 16 * 1024; // 16 KB
export const MAX_SKIP_IDS = 12;

export function isProductionRuntime(): boolean {
  return (
    process.env.VERCEL_ENV === 'production' ||
    process.env.NODE_ENV === 'production'
  );
}

/**
 * Extracts caller IP preferring non-spoofable platform-managed headers.
 * Priority: x-vercel-forwarded-for -> x-real-ip -> rightmost x-forwarded-for hop -> socket.remoteAddress
 */
export function getTrustedClientIp(req: VercelRequest): string {
  const vercelFwd = req.headers?.['x-vercel-forwarded-for'];
  const rawVercel = Array.isArray(vercelFwd) ? vercelFwd[0] : vercelFwd;
  if (typeof rawVercel === 'string' && rawVercel.trim()) {
    const first = rawVercel.split(',')[0]?.trim();
    if (first) return first.slice(0, 64);
  }

  const realIp = req.headers?.['x-real-ip'];
  const rawReal = Array.isArray(realIp) ? realIp[0] : realIp;
  if (typeof rawReal === 'string' && rawReal.trim()) {
    return rawReal.trim().slice(0, 64);
  }

  const fwd = req.headers?.['x-forwarded-for'];
  const rawFwd = Array.isArray(fwd) ? fwd[fwd.length - 1] : fwd;
  if (typeof rawFwd === 'string' && rawFwd.trim()) {
    const parts = rawFwd
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1].slice(0, 64);
  }

  return (req.socket?.remoteAddress || 'unknown').trim().slice(0, 64) || 'unknown';
}

interface RateBucketConfig {
  windowMs: number;
  maxRequests: number;
}

/**
 * Creates a lightweight in-memory per-instance rate limiter.
 * Note: On Vercel Serverless, memory is NOT shared across parallel instances
 * or cold starts. Use a shared store (e.g. Redis/KV) if strict global quotas are needed.
 */
export function createInstanceRateLimiter(config: RateBucketConfig) {
  const buckets = new Map<string, number[]>();

  return function isRateLimited(req: VercelRequest): boolean {
    const ip = getTrustedClientIp(req);
    const now = Date.now();
    const recent = (buckets.get(ip) || []).filter(
      (ts) => now - ts < config.windowMs
    );
    if (recent.length >= config.maxRequests) {
      buckets.set(ip, recent);
      return true;
    }
    recent.push(now);
    buckets.set(ip, recent);

    if (buckets.size > 500) {
      for (const [key, list] of buckets.entries()) {
        if (!list.some((ts) => now - ts < config.windowMs)) {
          buckets.delete(key);
        }
      }
    }
    return false;
  };
}

function getRequestHost(req: VercelRequest): string {
  const fwdHost = req.headers?.['x-forwarded-host'];
  const rawFwd = Array.isArray(fwdHost) ? fwdHost[0] : fwdHost;
  const host = rawFwd || req.headers?.host || '';
  return String(host).split(',')[0].trim().toLowerCase();
}

/**
 * Enforces strict Same-Origin CORS in production. Never emits wildcard `*`.
 * Returns false if the request is rejected with 403.
 */
export function enforceSameOriginCors(
  req: VercelRequest,
  res: VercelResponse
): boolean {
  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const originHeader = req.headers?.origin;
  const rawOrigin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (!rawOrigin) {
    // Non-browser / same-origin requests without Origin header are allowed
    return true;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    res.status(403).json({ error: 'مصدر الطلب غير مسموح به.' });
    return false;
  }

  const reqHost = getRequestHost(req);
  const originHost = parsedOrigin.host.toLowerCase();
  const isSameOrigin = Boolean(reqHost && originHost === reqHost);

  if (isSameOrigin) {
    res.setHeader('Access-Control-Allow-Origin', parsedOrigin.origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    return true;
  }

  if (isProductionRuntime()) {
    res.status(403).json({ error: 'الطلب من نطاق خارجي غير مسموح به.' });
    return false;
  }

  // Allow localhost preview origin only in non-production environments
  const isLocalOrigin =
    parsedOrigin.hostname === 'localhost' ||
    parsedOrigin.hostname === '127.0.0.1';
  if (isLocalOrigin) {
    res.setHeader('Access-Control-Allow-Origin', parsedOrigin.origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    return true;
  }

  res.status(403).json({ error: 'الطلب من نطاق خارجي غير مسموح به.' });
  return false;
}

export function validateJsonPostRequest(
  req: VercelRequest,
  res: VercelResponse
): boolean {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(405).json({ error: 'الطريقة غير مدعومة. استخدم POST.' });
    return false;
  }

  const ctHeader = req.headers?.['content-type'];
  const rawCt = Array.isArray(ctHeader) ? ctHeader[0] : ctHeader;
  if (rawCt && !rawCt.toLowerCase().includes('application/json')) {
    res.status(415).json({ error: 'نوع المحتوى غير مدعوم. استخدم application/json.' });
    return false;
  }

  const clHeader = req.headers?.['content-length'];
  const rawCl = Array.isArray(clHeader) ? clHeader[0] : clHeader;
  if (rawCl && Number(rawCl) > MAX_REQUEST_BODY_BYTES) {
    res.status(413).json({ error: 'حجم الطلب يتجاوز الحد المسموح به.' });
    return false;
  }

  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    res.status(400).json({ error: 'جسم الطلب يجب أن يكون كائن JSON صالحاً.' });
    return false;
  }

  try {
    if (JSON.stringify(req.body).length > MAX_REQUEST_BODY_BYTES) {
      res.status(413).json({ error: 'حجم الطلب يتجاوز الحد المسموح به.' });
      return false;
    }
  } catch {
    res.status(400).json({ error: 'جسم الطلب غير صالح.' });
    return false;
  }

  const url = (req.body as { url?: unknown }).url;
  if (typeof url !== 'string' || !url.trim()) {
    res.status(400).json({ error: 'يرجى إدخال رابط صحيح.' });
    return false;
  }
  if (url.length > MAX_URL_LENGTH) {
    res.status(400).json({ error: 'طول الرابط يتجاوز الحد المسموح به.' });
    return false;
  }

  return true;
}

export function sanitizeHttpsUrlOrNull(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.length > 4096) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function sanitizeMediaResultForClient<
  T extends {
    thumbnail?: string | null;
    embedUrl?: string | null;
    webpage_url?: string;
    formats?: Array<{ directUrl: string }>;
  }
>(payload: T): T {
  const safeFormats = Array.isArray(payload.formats)
    ? payload.formats.filter((fmt) => Boolean(sanitizeHttpsUrlOrNull(fmt?.directUrl)))
    : [];
  const safeThumb = sanitizeHttpsUrlOrNull(payload.thumbnail);
  const rawEmbed = sanitizeHttpsUrlOrNull(payload.embedUrl);
  const safeEmbed =
    rawEmbed &&
    /^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/[a-zA-Z0-9_-]{11}(?:[?#]|$)/i.test(
      rawEmbed
    )
      ? rawEmbed
      : null;

  return {
    ...payload,
    thumbnail: safeThumb,
    embedUrl: safeEmbed,
    formats: safeFormats,
  } as T;
}
