import type { VercelRequest, VercelResponse } from '@vercel/node';
import { scanWebpageMedia } from './_lib/extractors.ts';
import { validatePublicHttpUrl } from './_lib/urlGuard.ts';

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'الطريقة غير مدعومة. استخدم POST.' });
  }

  const rawUrl = req.body?.url;
  const validUrl = await validatePublicHttpUrl(rawUrl);
  if (!validUrl) {
    return res.status(400).json({
      error: 'الرابط غير صالح. يرجى إدخال رابط موقع عام يبدأ بـ https://',
    });
  }

  try {
    const result = await scanWebpageMedia(validUrl.toString());
    return res.status(200).json(result);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'تعذر فحص وسائط الموقع.';
    return res.status(422).json({ error: message });
  }
}
