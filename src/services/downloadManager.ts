import {
  appendChunk,
  deleteChunksForJob,
  deleteJob,
  getChunksForJob,
  saveJob,
  saveLibraryItem,
} from './storage';
import { isSafeHttpsUrl } from '../utils/formatters';
import type { DownloadJob, LibraryItem } from '../types/media';

const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024; // 150 MB safety cap for in-browser Blob
const MAX_FFMPEG_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB cap for WASM memory
const MAX_FFMPEG_DURATION_SEC = 1800; // 30 minutes cap

const activeControllers = new Map<string, AbortController>();

export interface DownloadCallbacks {
  onJobUpdate: (job: DownloadJob) => void;
  onJobCompleted: (item: LibraryItem, jobId: string) => void;
}

function mergeUint8Arrays(arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let totalLength = 0;
  for (const arr of arrays) totalLength += arr.byteLength;
  const buffer = new ArrayBuffer(totalLength);
  const merged = new Uint8Array(buffer);
  let offset = 0;
  for (const arr of arrays) {
    merged.set(arr, offset);
    offset += arr.byteLength;
  }
  return merged;
}

export function pauseDownloadJob(jobId: string): void {
  const controller = activeControllers.get(jobId);
  if (controller) {
    controller.abort();
    activeControllers.delete(jobId);
  }
}

export function cleanupAllActiveDownloads(): void {
  for (const [, controller] of activeControllers.entries()) {
    controller.abort();
  }
  activeControllers.clear();
}

export async function cancelDownloadJob(jobId: string): Promise<void> {
  pauseDownloadJob(jobId);
  await deleteChunksForJob(jobId);
  await deleteJob(jobId);
}

export async function startOrResumeDownload(
  initialJob: DownloadJob,
  callbacks: DownloadCallbacks
): Promise<void> {
  if (activeControllers.has(initialJob.id)) {
    return;
  }

  const controller = new AbortController();
  activeControllers.set(initialJob.id, controller);

  let existingChunks = await getChunksForJob(initialJob.id);
  let downloadedBytes = existingChunks.reduce(
    (sum, c) => sum + c.data.byteLength,
    0
  );
  let nextChunkIndex =
    existingChunks.length > 0
      ? existingChunks[existingChunks.length - 1].index + 1
      : 0;

  let currentJob: DownloadJob = {
    ...initialJob,
    status: 'downloading',
    downloadedBytes,
    speedBps: 0,
    errorMessage: undefined,
  };
  await saveJob(currentJob);
  callbacks.onJobUpdate(currentJob);

  try {
    const headers: Record<string, string> = {};
    if (downloadedBytes > 0) {
      headers['Range'] = `bytes=${downloadedBytes}-`;
    }

    if (!isSafeHttpsUrl(currentJob.directUrl)) {
      throw new Error('رابط الوسائط غير آمن (يجب أن يبدأ بـ https:// فقط).');
    }

    let response: Response;
    try {
      response = await fetch(currentJob.directUrl, {
        headers,
        mode: 'cors',
        // Some CDNs (e.g. video.twimg.com) return 403 when a foreign
        // Referer is sent; omitting it lets the direct download work.
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
    } catch (directErr) {
      if (directErr instanceof DOMException && directErr.name === 'AbortError') {
        throw directErr;
      }
      throw new Error(
        'المصدر لا يسمح بسحب الملف مباشرة داخل المتصفح (سياسة CORS). اضغط على «تحميل مباشر من المصدر» لحفظه فوراً على جهازك.'
      );
    }

    if (!response.ok && response.status !== 206) {
      throw new Error(
        `رفض المصدر تحميل الملف مباشرة (${response.status}). يمكنك استخدام زر «تحميل مباشر من المصدر».`
      );
    }

    if (response.status === 200 && downloadedBytes > 0) {
      await deleteChunksForJob(currentJob.id);
      existingChunks = [];
      downloadedBytes = 0;
      nextChunkIndex = 0;
    }

    const contentRange = response.headers.get('content-range');
    const contentLength = Number(response.headers.get('content-length')) || 0;
    const responseMime = (
      response.headers.get('content-type') || ''
    ).toLowerCase();

    let totalBytes = currentJob.totalBytes;
    if (contentRange) {
      const totalMatch = /\/(\d+)$/.exec(contentRange);
      if (totalMatch) {
        totalBytes = parseInt(totalMatch[1], 10);
      }
    } else if (contentLength > 0) {
      totalBytes = downloadedBytes + contentLength;
    }

    currentJob = {
      ...currentJob,
      totalBytes,
      downloadedBytes,
    };
    await saveJob(currentJob);
    callbacks.onJobUpdate(currentJob);

    if (!response.body) {
      throw new Error('لم يرد الخادم بتدفق بيانات صالح.');
    }

    const reader = response.body.getReader();
    let pendingBuffers: Uint8Array[] = [];
    let pendingBytes = 0;
    const FLUSH_THRESHOLD = 262144; // 256 KB per IndexedDB write

    let windowStart = performance.now();
    let windowBytes = 0;

    const flushPending = async () => {
      if (pendingBytes === 0) return;
      const merged = mergeUint8Arrays(pendingBuffers);
      await appendChunk(currentJob.id, nextChunkIndex++, merged);
      pendingBuffers = [];
      pendingBytes = 0;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          if (downloadedBytes + value.byteLength > MAX_DOWNLOAD_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error(
              'حجم الملف أكبر من الحد الآمن للتخزين داخل المتصفح (150 ميجابايت). استخدم زر «تحميل مباشر من المصدر» لحفظه عبر المتصفح مباشرة.'
            );
          }
          pendingBuffers.push(value);
          pendingBytes += value.byteLength;
          downloadedBytes += value.byteLength;
          windowBytes += value.byteLength;

          if (pendingBytes >= FLUSH_THRESHOLD) {
            await flushPending();
          }

          const now = performance.now();
          const elapsedSec = (now - windowStart) / 1000;
          if (elapsedSec >= 0.35) {
            const speedBps = windowBytes / elapsedSec;
            windowStart = now;
            windowBytes = 0;
            currentJob = {
              ...currentJob,
              downloadedBytes,
              totalBytes,
              speedBps,
            };
            callbacks.onJobUpdate(currentJob);
          }
        }
      }
      await flushPending();
    } catch (readErr) {
      await flushPending();
      throw readErr;
    }

    activeControllers.delete(currentJob.id);

    const allChunkRecords = await getChunksForJob(currentJob.id);
    const fullBytes = mergeUint8Arrays(allChunkRecords.map((c) => c.data));

    const defaultExt =
      currentJob.mode === 'audio'
        ? 'mp3'
        : currentJob.mode === 'image'
        ? responseMime.includes('png')
          ? 'png'
          : responseMime.includes('webp')
          ? 'webp'
          : 'jpg'
        : 'mp4';

    const defaultMime =
      currentJob.mode === 'audio'
        ? 'audio/mpeg'
        : currentJob.mode === 'image'
        ? responseMime || 'image/jpeg'
        : 'video/mp4';

    let finalBlob = new Blob([fullBytes], { type: defaultMime });
    let finalExt = defaultExt;
    let finalMime = defaultMime;
    let finalDuration = currentJob.duration;

    const needsLocalProcessing =
      currentJob.mode !== 'image' &&
      (currentJob.trim.enabled ||
        (currentJob.mode === 'audio' && !responseMime.includes('mpeg')));

    if (needsLocalProcessing) {
      if (
        fullBytes.byteLength > MAX_FFMPEG_SIZE_BYTES ||
        currentJob.duration > MAX_FFMPEG_DURATION_SEC
      ) {
        throw new Error(
          'الملف يتجاوز الحد الآمن للمعالجة المحلية (100 ميجابايت أو 30 دقيقة). يمكنك تحميله مباشرة دون قص أو تحويل.'
        );
      }
      currentJob = {
        ...currentJob,
        downloadedBytes,
        totalBytes: fullBytes.byteLength,
        speedBps: 0,
        status: 'processing',
        ffmpegProgress: 0,
      };
      await saveJob(currentJob);
      callbacks.onJobUpdate(currentJob);

      const { processMediaLocally } = await import('./ffmpegEngine');
      const processed = await processMediaLocally({
        blob: finalBlob,
        inputExt: responseMime.includes('mpeg') ? 'mp3' : currentJob.ext || 'mp4',
        mode: currentJob.mode,
        bitrate: currentJob.bitrate || '192',
        trim: currentJob.trim,
        totalDuration: currentJob.duration,
        onProgress: (pct) => {
          currentJob = { ...currentJob, ffmpegProgress: pct };
          callbacks.onJobUpdate(currentJob);
        },
      });
      finalBlob = processed.blob;
      finalExt = processed.ext;
      finalMime = processed.mimeType;

      if (
        currentJob.trim.enabled &&
        currentJob.trim.endSec > currentJob.trim.startSec
      ) {
        finalDuration = Math.max(
          1,
          currentJob.trim.endSec - currentJob.trim.startSec
        );
      }
    }

    const libraryItem: LibraryItem = {
      id: currentJob.id,
      title: currentJob.title,
      qualityLabel: currentJob.trim.enabled
        ? `${currentJob.qualityLabel} (مقصوص)`
        : currentJob.qualityLabel,
      mediaType: currentJob.mode,
      mimeType: finalMime,
      ext: finalExt,
      duration: finalDuration,
      sizeBytes: finalBlob.size,
      sourceUrl: currentJob.url,
      thumbnail: currentJob.thumbnail,
      blob: finalBlob,
      createdAt: Date.now(),
    };

    await saveLibraryItem(libraryItem);
    await deleteChunksForJob(currentJob.id);
    await deleteJob(currentJob.id);

    callbacks.onJobCompleted(libraryItem, currentJob.id);
  } catch (err) {
    activeControllers.delete(currentJob.id);

    if (err instanceof DOMException && err.name === 'AbortError') {
      currentJob = {
        ...currentJob,
        downloadedBytes,
        speedBps: 0,
        status: 'paused',
      };
      await saveJob(currentJob);
      callbacks.onJobUpdate(currentJob);
      return;
    }

    const message =
      err instanceof Error
        ? err.message
        : 'انقطع الاتصال أثناء التحميل. يمكنك الضغط على استكمال للمتابعة.';

    currentJob = {
      ...currentJob,
      downloadedBytes,
      speedBps: 0,
      status: 'error',
      errorMessage: message,
    };
    await saveJob(currentJob);
    callbacks.onJobUpdate(currentJob);
  }
}
