import { buildDownloadUrl } from './extractorApi';
import { processMediaLocally } from './ffmpegEngine';
import {
  appendChunk,
  deleteChunksForJob,
  deleteJob,
  getChunksForJob,
  saveJob,
  saveLibraryItem,
} from './storage';
import type { DownloadJob, LibraryItem } from '../types/media';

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

const PROXY_REQUIRED_HOST_SUFFIXES = [
  'youtube.com',
  'youtu.be',
  'googlevideo.com',
  'tiktok.com',
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'tiktokv.com',
  'byteoversea.com',
  'ibytedtos.com',
  'instagram.com',
  'cdninstagram.com',
  'fbcdn.net',
  'facebook.com',
  'twimg.com',
  'x.com',
  'twitter.com',
];

function requiresProxyRelay(job: DownloadJob): boolean {
  if (
    job.clientHint === 'tiktok' ||
    job.clientHint === 'ios' ||
    job.clientHint === 'android' ||
    Boolean(job.cookieToken)
  ) {
    return true;
  }
  try {
    const host = new URL(job.directUrl).hostname.toLowerCase();
    return PROXY_REQUIRED_HOST_SUFFIXES.some(
      (s) => host === s || host.endsWith(`.${s}`)
    );
  } catch {
    return true;
  }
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

  const proxyStreamUrl = buildDownloadUrl({
    directUrl: currentJob.directUrl,
    filename: currentJob.title,
    ext: currentJob.ext || (currentJob.mode === 'audio' ? 'mp3' : 'mp4'),
    clientHint: currentJob.clientHint,
    cookieToken: currentJob.cookieToken,
  });

  try {
    const headers: Record<string, string> = {};
    if (downloadedBytes > 0) {
      headers['Range'] = `bytes=${downloadedBytes}-`;
    }

    let response: Response | null = null;
    if (!requiresProxyRelay(currentJob)) {
      try {
        const directRes = await fetch(currentJob.directUrl, {
          headers,
          mode: 'cors',
          signal: controller.signal,
        });
        if (directRes.ok || directRes.status === 206) {
          response = directRes;
        }
      } catch (directErr) {
        if (directErr instanceof DOMException && directErr.name === 'AbortError') {
          throw directErr;
        }
        // Cross-origin server lacks CORS headers; fall back transparently to /api/download
        response = null;
      }
    }

    if (!response) {
      response = await fetch(proxyStreamUrl, {
        headers,
        signal: controller.signal,
      });
    }

    if (!response.ok && response.status !== 206) {
      const errBody = await response.json().catch(() => ({}));
      throw new Error(errBody.error || `فشل التحميل (${response.status})`);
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
