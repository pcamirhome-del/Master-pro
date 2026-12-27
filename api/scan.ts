import type { VercelRequest, VercelResponse } from '@vercel/node';
import { scanWebpageMedia } from './_lib/extractors.ts';
import {
  createInstanceRateLimiter,
  enforceSameOriginCors,
  sanitizeHttpsUrlOrNull,
  validateJsonPostRequest,
} from './_lib/httpSecurity.ts';
import { validatePublicHttpUrl } from './_lib/urlGuard.ts';

const isRateLimited = createInstanceRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 20,
});

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  if (!enforceSameOriginCors(req, res)) return;

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (!validateJsonPostRequest(req, res)) return;

  if (isRateLimited(req)) {
    return res.status(429).json({
      error: 'تم إرسال عدد كبير من طلبات الفحص. يرجى الانتظار دقيقة ثم المحاولة.',
    });
  }

  const rawUrl = (req.body as { url: string }).url;
  const validUrl = await validatePublicHttpUrl(rawUrl);
  if (!validUrl) {
    return res.status(400).json({
      error: 'الرابط غير صالح. يرجى إدخال رابط موقع عام يبدأ بـ https://',
    });
  }

  try {
    const result = await scanWebpageMedia(validUrl.toString());
    const safeItems = (result.items || []).filter((item) =>
      Boolean(sanitizeHttpsUrlOrNull(item.url))
    );
    return res.status(200).json({
      ...result,
      items: safeItems,
    });
  } catch {
    return res.status(422).json({
      error: 'تعذر فحص وسائط الموقع حالياً. تأكد أن الصفحة عامة ومتاحة.',
    });
  }
}
