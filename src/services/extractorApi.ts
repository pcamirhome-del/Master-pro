import type { InspectedMedia } from '../types/media';

export async function extractMediaUrl(url: string): Promise<InspectedMedia> {
  let res: Response;
  try {
    res = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
  } catch {
    throw new Error('تعذر الاتصال بخادم الاستخراج. تحقق من اتصال الإنترنت.');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      data.error || 'تعذر استخراج بيانات الوسائط من هذا الرابط.'
    );
  }
  return data as InspectedMedia;
}

export function buildDownloadUrl(params: {
  directUrl: string;
  filename: string;
  ext: string;
}): string {
  const qs = new URLSearchParams({
    url: params.directUrl,
    filename: params.filename,
    ext: params.ext,
  });
  return `/api/download?${qs.toString()}`;
}

export function buildBrowseUrl(targetUrl: string): string {
  return `/api/browse?url=${encodeURIComponent(targetUrl)}`;
}
