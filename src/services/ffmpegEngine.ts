import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile } from '@ffmpeg/util';
import type { MediaMode, TrimOptions } from '../types/media';

const FFMPEG_CORE_CDNS = [
  'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm',
  'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm',
];

const MAX_FFMPEG_CORE_BYTES = 45 * 1024 * 1024;
const MAX_FFMPEG_INPUT_BYTES = 100 * 1024 * 1024;
const MAX_FFMPEG_DURATION_SEC = 1800;

let ffmpegInstance: FFmpeg | null = null;
let loadingPromise: Promise<FFmpeg> | null = null;

function assertPinnedCdnUrl(url: string): void {
  const parsed = new URL(url);
  if (
    parsed.protocol !== 'https:' ||
    (parsed.hostname !== 'cdn.jsdelivr.net' && parsed.hostname !== 'unpkg.com') ||
    !parsed.pathname.includes('@ffmpeg/core@0.12.10/')
  ) {
    throw new Error('مصدر محرك المعالجة غير موثوق.');
  }
}

async function fetchVerifiedBlobUrl(
  url: string,
  expectedMime: string,
  verifyWasmMagic: boolean
): Promise<string> {
  assertPinnedCdnUrl(url);
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(url, { mode: 'cors', referrerPolicy: 'no-referrer', signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength <= 0 || buf.byteLength > MAX_FFMPEG_CORE_BYTES) {
      throw new Error('حجم ملف محرك المعالجة غير متوقع.');
    }
    if (verifyWasmMagic) {
      const header = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
      // Validate WebAssembly binary magic bytes: \0asm
      if (
        header.length < 4 ||
        header[0] !== 0x00 ||
        header[1] !== 0x61 ||
        header[2] !== 0x73 ||
        header[3] !== 0x6d
      ) {
        throw new Error('ملف محرك المعالجة (WASM) تالف أو غير صالح.');
      }
    }
    const blob = new Blob([buf], { type: expectedMime });
    return URL.createObjectURL(blob);
  } finally {
    window.clearTimeout(timer);
  }
}

async function getFFmpeg(): Promise<FFmpeg> {
  if (ffmpegInstance && ffmpegInstance.loaded) {
    return ffmpegInstance;
  }
  if (loadingPromise) {
    return loadingPromise;
  }

  loadingPromise = (async () => {
    const ffmpeg = new FFmpeg();
    let lastError: unknown = null;

    for (const baseURL of FFMPEG_CORE_CDNS) {
      let coreURL = '';
      let wasmURL = '';
      try {
        [coreURL, wasmURL] = await Promise.all([
          fetchVerifiedBlobUrl(`${baseURL}/ffmpeg-core.js`, 'text/javascript', false),
          fetchVerifiedBlobUrl(
            `${baseURL}/ffmpeg-core.wasm`,
            'application/wasm',
            true
          ),
        ]);
        await ffmpeg.load({ coreURL, wasmURL });
        ffmpegInstance = ffmpeg;
        return ffmpeg;
      } catch (err) {
        lastError = err;
      } finally {
        if (coreURL) URL.revokeObjectURL(coreURL);
        if (wasmURL) URL.revokeObjectURL(wasmURL);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('تعذر تحميل محرك المعالجة المحلي من شبكة CDN.');
  })();

  try {
    return await loadingPromise;
  } catch (err) {
    loadingPromise = null;
    throw err;
  }
}

function encodeWavFromAudioBuffer(
  buffer: AudioBuffer,
  startSec: number,
  endSec: number
): Blob {
  const sampleRate = buffer.sampleRate;
  const channels = Math.min(2, buffer.numberOfChannels);
  const startSample = Math.max(0, Math.floor(startSec * sampleRate));
  const endSample =
    endSec > startSec
      ? Math.min(buffer.length, Math.floor(endSec * sampleRate))
      : buffer.length;
  const frameCount = Math.max(1, endSample - startSample);

  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  const dataSize = frameCount * blockAlign;
  const out = new ArrayBuffer(44 + dataSize);
  const view = new DataView(out);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < frameCount; i++) {
    for (let ch = 0; ch < channels; ch++) {
      const sample = buffer.getChannelData(ch)[startSample + i] || 0;
      const clamped = Math.max(-1, Math.min(1, sample));
      view.setInt16(
        offset,
        clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff,
        true
      );
      offset += 2;
    }
  }

  return new Blob([out], { type: 'audio/wav' });
}

async function trimAudioWithWebAudio(
  blob: Blob,
  trim: TrimOptions,
  onProgress?: (percent: number) => void
): Promise<{ blob: Blob; ext: string; mimeType: string }> {
  if (onProgress) onProgress(35);
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext })
      .webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const arrBuf = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrBuf);
    if (onProgress) onProgress(75);
    const start = trim.enabled ? trim.startSec : 0;
    const end = trim.enabled ? trim.endSec : decoded.duration;
    const wavBlob = encodeWavFromAudioBuffer(decoded, start, end);
    if (onProgress) onProgress(100);
    return { blob: wavBlob, ext: 'wav', mimeType: 'audio/wav' };
  } finally {
    await ctx.close().catch(() => {});
  }
}

export interface ProcessMediaParams {
  blob: Blob;
  inputExt: string;
  mode: MediaMode;
  bitrate?: string;
  trim: TrimOptions;
  totalDuration?: number;
  onProgress?: (percent: number) => void;
}

export async function processMediaLocally({
  blob,
  inputExt,
  mode,
  bitrate = '192',
  trim,
  totalDuration = 0,
  onProgress,
}: ProcessMediaParams): Promise<{ blob: Blob; ext: string; mimeType: string }> {
  if (blob.size > MAX_FFMPEG_INPUT_BYTES || totalDuration > MAX_FFMPEG_DURATION_SEC) {
    throw new Error(
      'حجم أو مدة الملف تتجاوز الحد الآمن للمعالجة المحلية (100 ميجابايت أو 30 دقيقة).'
    );
  }

  try {
    const ffmpeg = await getFFmpeg();
    const jobTag = Math.random().toString(36).slice(2, 9);
    const safeInExt = (inputExt || 'mp4').replace(/[^a-zA-Z0-9]/g, '') || 'mp4';
    const inName = `in_${jobTag}.${safeInExt}`;
    const outExt = mode === 'audio' ? 'mp3' : 'mp4';
    const outName = `out_${jobTag}.${outExt}`;

    const progressHandler = ({ progress }: { progress: number }) => {
      if (onProgress && Number.isFinite(progress)) {
        const pct = Math.max(0, Math.min(100, Math.round(progress * 100)));
        onProgress(pct);
      }
    };

    ffmpeg.on('progress', progressHandler);

    try {
      await ffmpeg.writeFile(inName, await fetchFile(blob));

      const args: string[] = [];
      if (trim.enabled && trim.endSec > trim.startSec) {
        args.push('-ss', String(trim.startSec), '-to', String(trim.endSec));
      }
      args.push('-i', inName);

      if (mode === 'audio') {
        args.push(
          '-vn',
          '-c:a',
          'libmp3lame',
          '-b:a',
          bitrate === '128' ? '128k' : '192k',
          outName
        );
      } else {
        args.push('-c', 'copy', '-movflags', '+faststart', outName);
      }

      const exitCode = await ffmpeg.exec(args);
      if (exitCode !== 0) {
        throw new Error('FFmpeg exit error');
      }

      const rawOutput = await ffmpeg.readFile(outName);
      const bytes =
        rawOutput instanceof Uint8Array
          ? new Uint8Array(rawOutput)
          : new TextEncoder().encode(String(rawOutput));

      const mimeType = mode === 'audio' ? 'audio/mpeg' : 'video/mp4';
      if (onProgress) onProgress(100);

      return {
        blob: new Blob([bytes], { type: mimeType }),
        ext: outExt,
        mimeType,
      };
    } finally {
      ffmpeg.off('progress', progressHandler);
      await ffmpeg.deleteFile(inName).catch(() => {});
      await ffmpeg.deleteFile(outName).catch(() => {});
    }
  } catch {
    if (mode === 'audio') {
      return trimAudioWithWebAudio(blob, trim, onProgress);
    }

    if (
      trim.enabled &&
      totalDuration > 0 &&
      trim.endSec > trim.startSec &&
      blob.size > 0
    ) {
      const startByte = Math.floor((trim.startSec / totalDuration) * blob.size);
      const endByte = Math.min(
        blob.size,
        Math.ceil((trim.endSec / totalDuration) * blob.size)
      );
      if (onProgress) onProgress(100);
      return {
        blob: blob.slice(startByte, endByte, 'video/mp4'),
        ext: 'mp4',
        mimeType: 'video/mp4',
      };
    }

    if (onProgress) onProgress(100);
    return {
      blob,
      ext: inputExt || 'mp4',
      mimeType: blob.type || 'video/mp4',
    };
  }
}
