import dns from 'node:dns/promises';
import net from 'node:net';

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIp(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(normalized)) {
    return isPrivateIpv4(normalized);
  }
  if (net.isIPv6(normalized)) {
    if (normalized === '::1' || normalized === '::') return true;
    if (normalized.startsWith('::ffff:')) {
      return isPrivateIpv4(normalized.slice(7));
    }
    if (/^(fc|fd|fe8|fe9|fea|feb)/i.test(normalized)) {
      return true;
    }
    return false;
  }
  return true;
}

export async function validatePublicHttpUrl(raw: unknown): Promise<URL | null> {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    BLOCKED_HOSTS.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return null;
  }

  if (net.isIP(host)) {
    return isPrivateIp(host) ? null : parsed;
  }

  try {
    const records = await dns.lookup(host, { all: true });
    if (!records.length) return null;
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        return null;
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

export interface SafeFetchOptions {
  forwardCookiesOnRedirect?: boolean;
}

const TIKTOK_CDN_SUFFIXES = [
  'tiktok.com',
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'tiktokcdn-in.com',
  'tiktokv.com',
  'tiktokv.us',
  'tiktokw.us',
  'byteoversea.com',
  'ibytedtos.com',
  'ibyteimg.com',
  'muscdn.com',
  'musical.ly',
  'akamaized.net',
];

export function isAllowedTikTokCdnHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return TIKTOK_CDN_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}

export function sanitizeCookieHeader(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\r\n\x00-\x1f\x7f]/g, '');
  const pairs: string[] = [];
  for (const part of cleaned.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) && value.length > 0) {
      pairs.push(`${name}=${value}`);
    }
  }
  return pairs.join('; ').slice(0, 4096);
}

function collectSetCookies(headers: Headers, jar: Map<string, string>): void {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
  const list =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : headers.get('set-cookie')
      ? [headers.get('set-cookie') as string]
      : [];

  for (const rawEntry of list) {
    const firstPart = rawEntry.split(';')[0]?.trim();
    if (!firstPart) continue;
    const eq = firstPart.indexOf('=');
    if (eq <= 0) continue;
    const name = firstPart.slice(0, eq).trim();
    const value = firstPart.slice(eq + 1).trim();
    if (/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) && value) {
      jar.set(name, value);
    }
  }
}

export async function safeFetch(
  initialUrl: string,
  init: RequestInit = {},
  maxRedirects = 6,
  options: SafeFetchOptions = {}
): Promise<{ response: Response; finalUrl: string; cookies: string }> {
  let currentUrl = initialUrl;
  const cookieJar = new Map<string, string>();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const valid = await validatePublicHttpUrl(currentUrl);
    if (!valid) {
      throw new Error('الرابط غير مسموح به أو يشير إلى عنوان داخلي غير صالح.');
    }

    const reqHeaders = new Headers(init.headers || {});
    if (options.forwardCookiesOnRedirect && cookieJar.size > 0) {
      const serialized = Array.from(cookieJar.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
      if (serialized) {
        reqHeaders.set('Cookie', serialized);
      }
    }

    const res = await fetch(valid.toString(), {
      ...init,
      headers: reqHeaders,
      redirect: 'manual',
    });

    collectSetCookies(res.headers, cookieJar);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        const cookies = Array.from(cookieJar.entries())
          .map(([k, v]) => `${k}=${v}`)
          .join('; ');
        return { response: res, finalUrl: valid.toString(), cookies };
      }
      await res.body?.cancel().catch(() => {});
      currentUrl = new URL(location, valid).toString();
      continue;
    }

    const cookies = Array.from(cookieJar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    return { response: res, finalUrl: valid.toString(), cookies };
  }

  throw new Error('تجاوز الرابط عدد إعادة التوجيه المسموح به.');
}

export function sanitizeHeaderFilename(name: string, ext: string): string {
  const cleanName = name
    .replace(/[\r\n"\\/<>:|?*]/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 72)
    .trim();
  const cleanExt = ext.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'mp4';
  return `${cleanName || 'mediasafe'}.${cleanExt}`;
}

