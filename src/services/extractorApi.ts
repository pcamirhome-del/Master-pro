import type {
  ClientUaHint,
  InspectedMedia,
  WebpageScanResult,
} from '../types/media';

export async function extractMediaUrl(url: string): Promise<InspectedMedia> {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 25000);

  let res: Response;
  try {
    res = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error(
        'استغرق استخراج الجودات وقتاً أطول من المعتاد (25 ثانية). يرجى المحاولة مرة أخرى.'
      );
    }
    throw new Error('تعذر الاتصال بخادم الاستخراج. تحقق من اتصال الإنترنت.');
  } finally {
    window.clearTimeout(timeoutId);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      data.error || 'تعذر استخراج بيانات الوسائط من هذا الرابط.'
    );
  }
  return data as InspectedMedia;
}

export async function scanWebpageUrl(url: string): Promise<WebpageScanResult> {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 20000);

  let res: Response;
  try {
    res = await fetch('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('انتهت مهلة فحص الصفحة (20 ثانية). يرجى المحاولة مرة أخرى.');
    }
    throw new Error('تعذر الاتصال بخادم فحص الصفحة. تحقق من اتصال الإنترنت.');
  } finally {
    window.clearTimeout(timeoutId);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'تعذر فحص وسائط هذا الموقع.');
  }
  return data as WebpageScanResult;
}

export function buildDownloadUrl(params: {
  directUrl: string;
  filename: string;
  ext: string;
  clientHint?: ClientUaHint;
  cookieToken?: string;
}): string {
  const qs = new URLSearchParams({
    url: params.directUrl,
    filename: params.filename,
    ext: params.ext,
  });
  if (params.clientHint && params.clientHint !== 'default') {
    qs.set('ua', params.clientHint);
  }
  if (params.cookieToken) {
    qs.set('ck', params.cookieToken);
  }
  return `/api/download?${qs.toString()}`;
}

