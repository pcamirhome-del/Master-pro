import dns from 'node:dns/promises';
import net from 'node:net';

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  '0.0.0.0',
]);

/** Strict exact-domain or subdomain match (blocks spoofing like evil-tiktok.com). */
export function isExactHostOrSubdomain(hostname: string, domain: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  const d = domain.toLowerCase().replace(/^\.+|\.+$/g, '');
  return h === d || h.endsWith(`.${d}`);
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  // Documentation / test / benchmark reserved ranges
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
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
      const tail = normalized.slice(7);
      if (net.isIPv4(tail)) return isPrivateIpv4(tail);
      // Hex IPv4-mapped form e.g. ::ffff:7f00:1 or ::ffff:a9fe:a9fe
      const hexParts = tail.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
          return isPrivateIpv4(ipv4);
        }
      }
      return true;
    }
    if (/^(fc|fd|fe8|fe9|fea|feb|ff)/i.test(normalized)) {
      return true;
    }
    return false;
  }
  return true;
}

export async function validatePublicHttpUrl(raw: unknown): Promise<URL | null> {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !host ||
    BLOCKED_HOSTS.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.arpa')
  ) {
    return null;
  }

  const unbracketed = host.replace(/^\[|\]$/g, '');
  if (net.isIP(unbracketed)) {
    return isPrivateIp(unbracketed) ? null : parsed;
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

export async function validatePublicHttpsUrl(raw: unknown): Promise<URL | null> {
  const valid = await validatePublicHttpUrl(raw);
  if (!valid || valid.protocol !== 'https:') return null;
  return valid;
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
  return TIKTOK_CDN_SUFFIXES.some((s) => isExactHostOrSubdomain(h, s));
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
  let initialOriginHost = '';
  const cookieJar = new Map<string, string>();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const valid = await validatePublicHttpUrl(currentUrl);
    if (!valid) {
      throw new Error('الرابط غير مسموح به أو يشير إلى عنوان داخلي غير صالح.');
    }
    if (hop === 0) {
      initialOriginHost = valid.hostname.toLowerCase();
    }

    const reqHeaders = new Headers(init.headers || {});
    const isSameHost = valid.hostname.toLowerCase() === initialOriginHost;
    if (!isSameHost) {
      reqHeaders.delete('authorization');
      reqHeaders.delete('cookie');
    } else if (options.forwardCookiesOnRedirect && cookieJar.size > 0) {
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
      let nextUrl: string;
      try {
        nextUrl = new URL(location, valid).toString();
      } catch {
        throw new Error('عنوان إعادة التوجيه غير صالح.');
      }
      currentUrl = nextUrl;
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
    .replace(/[\r\n"\\/<>:|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 72)
    .trim();
  const cleanExt = ext.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'mp4';
  return `${cleanName || 'mediasafe'}.${cleanExt}`;
}

export const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB cap

/** Reads response body as UTF-8 text up to maxBytes, canceling the stream if exceeded. */
export async function readResponseTextLimited(
  response: Response,
  maxBytes = MAX_PROVIDER_RESPONSE_BYTES
): Promise<string> {
  if (!response.body) {
    const raw = await response.text().catch(() => '');
    if (raw.length > maxBytes) {
      throw new Error('response_too_large');
    }
    return raw;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let received = 0;
  let result = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('response_too_large');
      }
      result += decoder.decode(value, { stream: true });
    }
    result += decoder.decode();
    return result;
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
}
