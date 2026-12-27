import type { VercelRequest, VercelResponse } from '@vercel/node';
import { enforceSameOriginCors } from './_lib/httpSecurity.ts';

export default function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  if (!enforceSameOriginCors(req, res)) return;

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  return res.status(410).json({
    error:
      'تم إيقاف تمرير ملفات الوسائط عبر الخادم لتوفير الباندويث. يتم التحميل مباشرة من رابط المصدر CDN على جهازك.',
  });
}
