export type TabId = 'home' | 'download' | 'library';

export type MediaMode = 'video' | 'audio' | 'image';

export type ClientUaHint = 'ios' | 'android' | 'tiktok' | 'default';

export interface MediaFormat {
  id: string;
  label: string;
  height: number | null;
  width: number | null;
  fps: number | null;
  ext: string;
  vcodec: string | null;
  acodec: string | null;
  tbr: number | null;
  filesize: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
  isOriginalBest: boolean;
  directUrl: string;
  bitrate?: number;
  clientHint?: ClientUaHint;
  cookieToken?: string;
  mode: MediaMode;
}

export interface InspectedMedia {
  id: string;
  title: string;
  thumbnail: string | null;
  duration: number;
  uploader: string;
  webpage_url: string;
  extractor: string;
  mediaType: MediaMode;
  formats: MediaFormat[];
  embedUrl?: string | null;
  metadataOnly?: boolean;
  notice?: string | null;
}

export interface TrimOptions {
  enabled: boolean;
  startSec: number;
  endSec: number;
}

export type DownloadStatus =
  | 'downloading'
  | 'paused'
  | 'processing'
  | 'error'
  | 'completed';

export interface DownloadJob {
  id: string;
  url: string;
  directUrl: string;
  ext: string;
  bitrate?: string;
  clientHint?: ClientUaHint;
  cookieToken?: string;
  title: string;
  qualityLabel: string;
  mode: MediaMode;
  mediaType: MediaMode;
  thumbnail: string | null;
  duration: number;
  totalBytes: number | null;
  downloadedBytes: number;
  speedBps: number;
  status: DownloadStatus;
  errorMessage?: string;
  trim: TrimOptions;
  ffmpegProgress: number;
  createdAt: number;
}

export interface DownloadChunkRecord {
  jobId: string;
  index: number;
  data: Uint8Array;
}

export interface LibraryItem {
  id: string;
  title: string;
  qualityLabel: string;
  mediaType: MediaMode;
  mimeType: string;
  ext: string;
  duration: number;
  sizeBytes: number;
  sourceUrl: string;
  thumbnail: string | null;
  blob: Blob;
  createdAt: number;
}

export interface ScannedMediaAsset {
  id: string;
  kind: 'video' | 'image';
  title: string;
  url: string;
  ext: string;
  filesize: number | null;
}

export interface WebpageScanResult {
  pageUrl: string;
  title: string;
  items: ScannedMediaAsset[];
}

