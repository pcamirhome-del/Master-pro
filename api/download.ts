import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  MOBILE_UA,
  YOUTUBE_ANDROID_UA,
  YOUTUBE_IOS_UA,
} from './_lib/extractors.ts';
import {
  isAllowedTikTokCdnHost,
  safeFetch,
  sanitizeCookieHeader,
  sanitizeHeaderFilename,
  validatePublicHttpUrl,
} from './_lib/urlGuard.ts';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
) {
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'الطريقة غير مدعومة.' });
  }

  const rawUrl = Array.isArray(req.query.url)
    ? req.query.url[0]
    : req.query.url;
  const validUrl = await validatePublicHttpUrl(rawUrl);
  if (!validUrl) {
    return res.status(400).json({ error: 'رابط الوسائط غير صالح.' });
  }

  const ext = String(
    Array.isArray(req.query.ext) ? req.query.ext[0] : req.query.ext || 'mp4'
  );
  const title = String(
    Array.isArray(req.query.filename)
      ? req.query.filename[0]
      : req.query.filename || 'mediasafe'
  );
  const uaHint = String(
    Array.isArray(req.query.ua) ? req.query.ua[0] : req.query.ua || ''
  ).toLowerCase();
  const rawCk = String(
    Array.isArray(req.query.ck) ? req.query.ck[0] : req.query.ck || ''
  );

  const safeName = sanitizeHeaderFilename(title, ext);
  const isTikTokTarget =
    uaHint === 'tiktok' || isAllowedTikTokCdnHost(validUrl.hostname);

  const selectedUa = isTikTokTarget
    ? MOBILE_UA
    : uaHint === 'ios' || validUrl.searchParams.get('c') === 'IOS'
    ? YOUTUBE_IOS_UA
    : uaHint === 'android' || validUrl.searchParams.get('c') === 'ANDROID'
    ? YOUTUBE_ANDROID_UA
    : DESKTOP_UA;

  const upstreamHeaders: Record<string, string> = {
    'User-Agent': selectedUa,
  };

  if (isTikTokTarget) {
    upstreamHeaders['Referer'] = 'https://www.tiktok.com/';
    upstreamHeaders['Origin'] = 'https://www.tiktok.com';
    if (rawCk && isAllowedTikTokCdnHost(validUrl.hostname)) {
      try {
        const decoded = Buffer.from(rawCk, 'base64url').toString('utf8');
        const sanitized = sanitizeCookieHeader(decoded);
        if (sanitized) {
          upstreamHeaders['Cookie'] = sanitized;
        }
      } catch {
        // ignore invalid cookie token
      }
    }
  }

  if (req.headers.range) {
    upstreamHeaders['Range'] = String(req.headers.range);
  }

  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(), 15000);
  res.on('close', () => {
    clearTimeout(connectTimer);
    if (!res.writableEnded) {
      controller.abort();
    }
  });

  try {
    let upstream: Response;
    try {
      const result = await safeFetch(validUrl.toString(), {
        method: 'GET',
        headers: upstreamHeaders,
        signal: controller.signal,
      });
      upstream = result.response;
    } finally {
      clearTimeout(connectTimer);
    }

    if (!upstream.ok && upstream.status !== 206) {
      return res.status(upstream.status).json({
        error: `تعذر بث الملف من المصدر (${upstream.status}).`,
      });
    }

    res.status(upstream.status);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`
    );

    const passthrough = [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
    ];
    for (const h of passthrough) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }

    if (!upstream.headers.get('accept-ranges')) {
      res.setHeader('Accept-Ranges', 'bytes');
    }

    if (!upstream.body) {
      return res.end();
    }

    const nodeStream = Readable.fromWeb(
      upstream.body as Parameters<typeof Readable.fromWeb>[0]
    );
    nodeStream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    res.on('close', () => {
      if (!res.writableEnded) nodeStream.destroy();
    });

    try {
      await pipeline(nodeStream, res);
    } catch {
      if (!res.writableEnded) res.end();
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return;
    }
    if (!res.headersSent) {
      res.status(502).json({
        error: 'انقطع الاتصال أثناء تمرير البث من المصدر.',
      });
    }
  }
}
