import {
  ExtractionError,
  orchestrateExtraction,
  resetPlatformCircuit,
  type DiagnosticCode,
} from './orchestrator';
import type { InspectedMedia, WebpageScanResult } from '../types/media';

export { ExtractionError, resetPlatformCircuit, type DiagnosticCode };

export async function extractMediaUrl(
  url: string,
  onStatus?: (message: string) => void
): Promise<InspectedMedia> {
  return orchestrateExtraction(url, onStatus);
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

