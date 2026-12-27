import * as cheerio from 'cheerio';
import {
  DESKTOP_UA,
  MOBILE_UA,
  extractMediaMetadata,
  type ExtractedFormat,
  type ExtractedMediaResult,
  type ExtractedMode,
} from './extractors.ts';
import {
  PROVIDER_REGISTRY,
  getFallbackProviders,
  getProvidersForPlatform,
  type ProviderEntry,
  type RegistryPlatform,
} from './providerRegistry.ts';
import {
  isExactHostOrSubdomain,
  readResponseTextLimited,
  safeFetch,
  validatePublicHttpUrl,
} from './urlGuard.ts';
import {
  sanitizeHttpsUrlOrNull,
  sanitizeMediaResultForClient,
} from './httpSecurity.ts';

export type SupportedPlatform =
  | 'facebook'
  | 'tiktok'
  | 'twitter'
  | 'instagram'
  | 'youtube'
  | 'pinterest'
  | 'web';

export type ExtractionPhase = 'primary' | 'platform' | 'fallback';

export interface OrchestratorRequestOptions {
  phase?: ExtractionPhase;
  skipIds?: string[];
  batchOffset?: number;
  batchSize?: number;
  prioritizeProviderIds?: string[];
  requestStartedAt?: number;
}

export interface OrchestratorSuccessPayload extends ExtractedMediaResult {
  succeededId: string;
  failedIds: string[];
  blockedIds: string[];
  counts?: ExtractionCounts;
  _meta: {
    succeededId: string;
    failedIds: string[];
    blockedIds: string[];
    phase: ExtractionPhase;
    latencyMs: number;
    counts?: ExtractionCounts;
  };
}

export type DiagnosticCode =
  | 'short_url_resolve_failed'
  | 'private_or_unavailable'
  | 'photo_post_unsupported'
  | 'all_providers_blocked'
  | 'deadline_reached'
  | 'no_media_links_parsed';

export interface ExtractionCounts {
  total: number;
  skippedByClient: number;
  attempted: number;
  succeeded: number;
  http403: number;
  http429: number;
  challenge: number;
  parseFailed: number;
  timeout: number;
  otherFailed: number;
  cancelled: number;
  deadlineReached: boolean;
  elapsedMs: number;
  phase: ExtractionPhase;
  notYetAttempted: number;
}

export interface OrchestratorFailurePayload {
  error: string;
  succeededId: null;
  failedIds: string[];
  blockedIds: string[];
  nextOffset: number;
  hasMoreInPhase: boolean;
  phase: ExtractionPhase;
  deadlineReached?: boolean;
  diagnosticCode?: DiagnosticCode;
  skippedReason?: 'client_cooldown';
  counts?: ExtractionCounts;
}

const PER_ADAPTER_TIMEOUT_MS = 3200;
const TIKWM_TIMEOUT_MS = 9000;
const LOADER_POLL_TIMEOUT_MS = 3000;
const GLOBAL_DEADLINE_MS = 16000;
const MAX_PARALLEL_BATCH_SIZE = 3;

export const UNIFIED_EXTRACTION_FAILURE_MESSAGE =
  'تعذر استخراج جودات التحميل لهذا الرابط حالياً بسبب خصوصية الفيديو أو قيود الحماية من السحابة. تأكد أن المقطع عام ثم اضغط «إعادة المحاولة».';

const AD_OR_FOREIGN_REDIRECT_HOSTS = new Set([
  'google.com',
  'www.google.com',
  'github.com',
  't.me',
  'telegram.me',
  'telegram.org',
  'play.google.com',
  'apps.apple.com',
  'chromewebstore.google.com',
  'wa.me',
  'whatsapp.com',
  'discord.gg',
  'discord.com',
  'doubleclick.net',
  'googlesyndication.com',
  'adsterra.com',
  'propellerads.com',
  'popads.net',
  'onclickmax.com',
]);

export function detectPlatformFromUrl(rawUrl: string): SupportedPlatform {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    if (
      isExactHostOrSubdomain(h, 'facebook.com') ||
      isExactHostOrSubdomain(h, 'fb.watch') ||
      isExactHostOrSubdomain(h, 'fb.com')
    ) {
      return 'facebook';
    }
    if (
      isExactHostOrSubdomain(h, 'tiktok.com') ||
      isExactHostOrSubdomain(h, 'vm.tiktok.com') ||
      isExactHostOrSubdomain(h, 'vt.tiktok.com')
    ) {
      return 'tiktok';
    }
    if (
      isExactHostOrSubdomain(h, 'twitter.com') ||
      isExactHostOrSubdomain(h, 'x.com') ||
      isExactHostOrSubdomain(h, 't.co')
    ) {
      return 'twitter';
    }
    if (
      isExactHostOrSubdomain(h, 'instagram.com') ||
      isExactHostOrSubdomain(h, 'instagr.am')
    ) {
      return 'instagram';
    }
    if (
      isExactHostOrSubdomain(h, 'youtube.com') ||
      isExactHostOrSubdomain(h, 'youtu.be')
    ) {
      return 'youtube';
    }
    if (
      isExactHostOrSubdomain(h, 'pinterest.com') ||
      isExactHostOrSubdomain(h, 'pinterest.co.uk') ||
      isExactHostOrSubdomain(h, 'pinterest.fr') ||
      isExactHostOrSubdomain(h, 'pinterest.de') ||
      isExactHostOrSubdomain(h, 'pinterest.es') ||
      isExactHostOrSubdomain(h, 'pinterest.it') ||
      isExactHostOrSubdomain(h, 'pinterest.ca') ||
      isExactHostOrSubdomain(h, 'pinterest.jp') ||
      isExactHostOrSubdomain(h, 'pin.it')
    ) {
      return 'pinterest';
    }
  } catch {
    // malformed URL
  }
  return 'web';
}

function displayPlatformName(platform: SupportedPlatform): string {
  switch (platform) {
    case 'facebook':
      return 'Facebook';
    case 'tiktok':
      return 'TikTok';
    case 'twitter':
      return 'X / Twitter';
    case 'instagram':
      return 'Instagram';
    case 'youtube':
      return 'YouTube';
    case 'pinterest':
      return 'Pinterest';
    default:
      return 'Web Media';
  }
}

type BlockReason = 'http403' | 'http429' | 'challenge';
export type ProviderFailureReason = BlockReason | 'parseFailed' | 'timeout' | 'otherFailed';

export function classifyBlockReason(status: number, body: string): BlockReason | null {
  if (status === 403) return 'http403';
  if (status === 429) return 'http429';
  if (!body) return null;
  const sample = body.slice(0, 14000).toLowerCase();
  if (
    sample.includes('just a moment...') ||
    sample.includes('cf-chl-') ||
    sample.includes('challenge-platform') ||
    sample.includes('turnstile') ||
    sample.includes('g-recaptcha') ||
    sample.includes('hcaptcha') ||
    sample.includes('attention required! | cloudflare') ||
    sample.includes('enable javascript and cookies to continue')
  ) {
    return 'challenge';
  }
  return null;
}

function emptyCounts(
  phase: ExtractionPhase,
  total = 0,
  skippedByClient = 0,
  elapsedMs = 0,
  deadlineReached = false
): ExtractionCounts {
  return {
    total,
    skippedByClient,
    attempted: 0,
    succeeded: 0,
    http403: 0,
    http429: 0,
    challenge: 0,
    parseFailed: 0,
    timeout: 0,
    otherFailed: 0,
    cancelled: 0,
    deadlineReached,
    elapsedMs,
    phase,
    notYetAttempted: Math.max(0, total - skippedByClient),
  };
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === 'object' && 'name' in err) {
    return (err as { name?: string }).name === 'AbortError';
  }
  return false;
}

function isAdOrForeignHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (AD_OR_FOREIGN_REDIRECT_HOSTS.has(h)) return true;
  for (const blocked of AD_OR_FOREIGN_REDIRECT_HOSTS) {
    if (h.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

function isDirectMediaCandidateUrl(rawUrl: string, providerOriginHost: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const h = parsed.hostname.toLowerCase();
    const providerHost = providerOriginHost.toLowerCase().replace(/^www\./, '');
    // Allow dedicated media CDN paths from the adapter's own domain only if clearly /video/media/
    if (h === providerHost || h.endsWith(`.${providerHost}`)) {
      if (!/\/(?:video\/media|media\/hdplay|media\/play)\//i.test(parsed.pathname)) {
        return false;
      }
    }
    if (isAdOrForeignHost(h)) return false;

    const pathLower = parsed.pathname.toLowerCase();
    const queryLower = parsed.search.toLowerCase();
    if (/\.html?$|\.php$/i.test(pathLower) && !/video|download|media|mime/.test(queryLower)) {
      return false;
    }

    const hasMediaExtension =
      /\.(mp4|webm|m4a|mp3|ogg|mov|jpg|jpeg|png|webp)(?:$|\?)/i.test(pathLower);
    const isKnownMediaCdn =
      /(?:^|\.)(?:fbcdn\.net|cdninstagram\.com|googlevideo\.com|video\.twimg\.com|pbs\.twimg\.com|tiktokcdn[^.]*\.com|tiktokv\.com|tiktokv\.us|tiktokw\.us|byteoversea\.com|ibytedtos\.com|ibyteimg\.com|muscdn\.com|musical\.ly|akamaized\.net|v\.pinimg\.com|i\.pinimg\.com|snapcdn\.app|rapidcdn\.app|tikcdn\.io|ssscdn\.io|tikwm\.com)$/i.test(
        h
      );
    const hasMediaQuery =
      /(?:[?&](?:mime_type=(?:video(?:_mp4)?|audio(?:_mpeg|_mp4)?)|mime=(?:video|audio)|content-type=(?:video|audio))|\/videoplayback(?:$|\?)|\/(?:video\/tos|aweme\/v1\/play)\/)/i.test(
        pathLower + queryLower
      );

    return hasMediaExtension || isKnownMediaCdn || hasMediaQuery;
  } catch {
    return false;
  }
}

export async function probeRemoteIsMedia(
  url: string,
  timeoutMs = 2000
): Promise<'video' | 'audio' | 'image' | 'html' | 'unknown'> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const { response, finalUrl } = await safeFetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': MOBILE_UA, Referer: 'https://www.tiktok.com/' },
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => {});
    if (isAdOrForeignHost(new URL(finalUrl).hostname)) return 'html';
    // Ignore unsupported HEAD responses (e.g. 405/501) or non-OK HEAD status
    if (!response.ok || response.status === 405 || response.status === 501) {
      return 'unknown';
    }
    const ct = (response.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) return 'html';
    if (ct.startsWith('video/')) return 'video';
    if (ct.startsWith('audio/')) return 'audio';
    if (ct.startsWith('image/')) return 'image';
    return 'unknown';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

const TIKTOK_TRACKING_PARAMS = new Set([
  'is_from_webapp',
  'sender_device',
  'sender_web_id',
  '_r',
  '_t',
  'lang',
  'web_id',
  'share_app_id',
  'share_link_id',
  'share_item_id',
  'checksum',
  'u_code',
  'sec_uid',
  'sec_user_id',
  'timestamp',
  'utm_source',
  'utm_campaign',
  'utm_medium',
  'social_sharing',
  'preview_pb',
  'tt_from',
  'referer_url',
  'refer',
]);

export interface NormalizedTikTokUrl {
  ok: boolean;
  canonicalUrl: string;
  videoId: string | null;
  isPhotoPost: boolean;
  wasShortUrl: boolean;
}

export async function normalizeTikTokUrl(rawUrl: string): Promise<NormalizedTikTokUrl> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      canonicalUrl: rawUrl,
      videoId: null,
      isPhotoPost: false,
      wasShortUrl: false,
    };
  }

  const host = parsed.hostname.toLowerCase();
  const isShort =
    isExactHostOrSubdomain(host, 'vt.tiktok.com') ||
    isExactHostOrSubdomain(host, 'vm.tiktok.com') ||
    (isExactHostOrSubdomain(host, 'tiktok.com') &&
      /^\/t\/[A-Za-z0-9_-]+/i.test(parsed.pathname));

  let resolvedUrl = rawUrl;
  if (isShort) {
    let expanded: string | null = null;
    for (const method of ['HEAD', 'GET'] as const) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      try {
        const { response, finalUrl } = await safeFetch(rawUrl, {
          method,
          headers: {
            'User-Agent': MOBILE_UA,
            Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          },
          signal: ctrl.signal,
        });
        await response.body?.cancel().catch(() => {});
        const fh = new URL(finalUrl).hostname.toLowerCase();
        if (!isAdOrForeignHost(fh) && isExactHostOrSubdomain(fh, 'tiktok.com')) {
          if (/\/(?:video|photo)\/\d+/i.test(finalUrl) || finalUrl !== rawUrl) {
            expanded = finalUrl;
            break;
          }
        }
      } catch {
        // retry with GET if HEAD failed
      } finally {
        clearTimeout(timer);
      }
    }

    if (!expanded) {
      return {
        ok: false,
        canonicalUrl: rawUrl,
        videoId: null,
        isPhotoPost: false,
        wasShortUrl: true,
      };
    }
    resolvedUrl = expanded;
  }

  let canonical = new URL(resolvedUrl);
  for (const key of Array.from(canonical.searchParams.keys())) {
    if (TIKTOK_TRACKING_PARAMS.has(key.toLowerCase())) {
      canonical.searchParams.delete(key);
    }
  }
  const match = /\/(video|photo)\/(\d+)/i.exec(canonical.pathname);
  const isPhotoPost = match?.[1]?.toLowerCase() === 'photo';
  const videoId = match?.[2] || null;

  return {
    ok: true,
    canonicalUrl: canonical.toString(),
    videoId,
    isPhotoPost,
    wasShortUrl: isShort,
  };
}

export async function fetchTikTokOEmbed(
  canonicalUrl: string
): Promise<{
  available: boolean;
  title: string | null;
  thumbnail: string | null;
  author: string | null;
} | null> {
  const endpoint = `https://www.tiktok.com/oembed?url=${encodeURIComponent(canonicalUrl)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const { response } = await safeFetch(endpoint, {
      method: 'GET',
      headers: {
        'User-Agent': DESKTOP_UA,
        Accept: 'application/json',
      },
      signal: ctrl.signal,
    });
    if (response.status === 400 || response.status === 404) {
      return { available: false, title: null, thumbnail: null, author: null };
    }
    if (!response.ok) return null;
    const data = (await response.json().catch(() => null)) as {
      title?: string;
      thumbnail_url?: string;
      author_name?: string;
    } | null;
    if (!data) return null;
    return {
      available: true,
      title: data.title?.trim() || null,
      thumbnail:
        data.thumbnail_url && /^https?:\/\//i.test(data.thumbnail_url)
          ? data.thumbnail_url
          : null,
      author: data.author_name?.trim() || null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface ParsedQuality {
  label: string;
  format: string;
  url: string;
  height: number | null;
  mode: ExtractedMode;
  size: number | null;
  hasAudio?: boolean;
}

function inferFormat(rawUrl: string, hintText = ''): {
  ext: string;
  mode: ExtractedMode;
  height: number | null;
} {
  const lower = `${rawUrl} ${hintText}`.toLowerCase();
  const isAudio =
    /\.(mp3|m4a|aac|opus|ogg)(?:$|\?)/i.test(rawUrl) ||
    /\bmp3\b|\baudio\b|صوت/.test(lower);
  if (isAudio) {
    return {
      ext: /\.m4a(?:$|\?)/i.test(rawUrl) ? 'm4a' : 'mp3',
      mode: 'audio',
      height: null,
    };
  }
  const isImage =
    /\.(jpg|jpeg|png|webp)(?:$|\?)/i.test(rawUrl) &&
    !/video|mp4|webm/.test(lower);
  if (isImage) {
    const extMatch = /\.(jpg|jpeg|png|webp)/i.exec(rawUrl);
    return {
      ext: extMatch ? extMatch[1].toLowerCase() : 'jpg',
      mode: 'image',
      height: null,
    };
  }
  let height: number | null = null;
  if (/\b2160p?\b|\b4k\b/.test(lower)) height = 2160;
  else if (/\b1440p?\b|\bqhd\b/.test(lower)) height = 1440;
  else if (/\b1080p?\b|\bfhd\b|\bfull hd\b/.test(lower)) height = 1080;
  else if (/\b720p?\b|\bhd\b/.test(lower)) height = 720;
  else if (/\b480p?\b|\bsd\b/.test(lower)) height = 480;
  else if (/\b360p?\b/.test(lower)) height = 360;

  return {
    ext: /\.webm(?:$|\?)/i.test(rawUrl) ? 'webm' : 'mp4',
    mode: 'video',
    height,
  };
}

function cleanLabel(text: string, mode: ExtractedMode, height: number | null): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned && cleaned.length <= 56 && !/https?:\/\//i.test(cleaned)) {
    if (/no watermark|بدون علامة/i.test(cleaned)) {
      return height ? `${height}p بدون علامة مائية (MP4)` : 'بدون علامة مائية (MP4)';
    }
    if (mode === 'audio') return 'تحميل الصوت MP3';
    return cleaned;
  }
  if (mode === 'audio') return 'تحميل الصوت MP3';
  if (mode === 'image') return 'الصورة الأصلية الأعلى';
  return height ? `${height}p (MP4)` : 'جودة متاحة (MP4)';
}

function extractQualitiesFromPayload(
  rawText: string,
  providerBaseUrl: string
): { title: string | null; thumbnail: string | null; qualities: ParsedQuality[] } {
  const providerHost = new URL(providerBaseUrl).hostname;
  const seen = new Set<string>();
  const qualities: ParsedQuality[] = [];
  let title: string | null = null;
  let thumbnail: string | null = null;

  const pushCandidate = (rawUrl: string | undefined, hintText = '', size: number | null = null) => {
    if (!rawUrl || typeof rawUrl !== 'string') return;
    let abs: string;
    try {
      abs = new URL(rawUrl.trim(), providerBaseUrl).toString();
    } catch {
      return;
    }
    if (seen.has(abs)) return;
    if (!isDirectMediaCandidateUrl(abs, providerHost)) return;
    seen.add(abs);
    const info = inferFormat(abs, hintText);
    qualities.push({
      label: cleanLabel(hintText, info.mode, info.height),
      format: info.ext,
      url: abs,
      height: info.height,
      mode: info.mode,
      size,
    });
  };

  // Attempt JSON parsing first (many AJAX endpoints return structured JSON)
  let htmlToParse = rawText;
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const json = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof json.title === 'string') title = json.title.slice(0, 140);
      if (typeof json.thumbnail === 'string' && /^https?:\/\//i.test(json.thumbnail)) {
        thumbnail = json.thumbnail;
      } else if (typeof json.cover === 'string' && /^https?:\/\//i.test(json.cover)) {
        thumbnail = json.cover;
      }

      if (typeof json.data === 'string') htmlToParse = json.data;
      else if (typeof json.html === 'string') htmlToParse = json.html;

      const scanObject = (node: unknown, depth = 0) => {
        if (!node || depth > 5) return;
        if (typeof node === 'string' && /^https?:\/\//i.test(node)) {
          pushCandidate(node);
          return;
        }
        if (Array.isArray(node)) {
          for (const item of node) scanObject(item, depth + 1);
          return;
        }
        if (typeof node === 'object') {
          const rec = node as Record<string, unknown>;
          const candidateUrl =
            (typeof rec.url === 'string' && rec.url) ||
            (typeof rec.download_url === 'string' && rec.download_url) ||
            (typeof rec.href === 'string' && rec.href) ||
            (typeof rec.play === 'string' && rec.play) ||
            (typeof rec.hd === 'string' && rec.hd) ||
            (typeof rec.sd === 'string' && rec.sd) ||
            null;
          if (candidateUrl) {
            const labelHint = String(
              rec.quality || rec.label || rec.resolution || rec.text || rec.format || ''
            );
            const sizeNum = Number(rec.size || rec.filesize || 0);
            pushCandidate(
              candidateUrl,
              labelHint,
              Number.isFinite(sizeNum) && sizeNum > 0 ? sizeNum : null
            );
          }
          for (const [k, v] of Object.entries(rec)) {
            if (k === 'thumbnail' || k === 'cover' || k === 'poster') {
              if (!thumbnail && typeof v === 'string' && /^https?:\/\//i.test(v)) {
                thumbnail = v;
              }
              continue;
            }
            if (typeof v === 'object' || (typeof v === 'string' && /^https?:\/\//i.test(v))) {
              scanObject(v, depth + 1);
            }
          }
        }
      };

      scanObject(json);
    } catch {
      // fall through to HTML parsing
    }
  }

  // Parse HTML fragments only if response is a real fragment/result (never full landing page)
  if (htmlToParse && qualities.length === 0) {
    const $ = cheerio.load(htmlToParse);
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href');
      const hint = `${$(el).text()} ${$(el).attr('title') || ''} ${$(el).attr('download') || ''}`;
      pushCandidate(href, hint);
    });
    $('video source, video, audio source, audio').each((_, el) => {
      pushCandidate($(el).attr('src'), $(el).attr('label') || '');
    });
    if (!title) {
      const hTitle = $('.title, .video-title, .result-title, h2, h3').first().text().trim();
      if (hTitle && hTitle.length <= 140) title = hTitle;
    }
    if (!thumbnail) {
      const imgSrc =
        $('img.thumb, .thumbnail img, video[poster]').first().attr('src') ||
        $('video[poster]').first().attr('poster') ||
        null;
      if (imgSrc && /^https?:\/\//i.test(imgSrc)) thumbnail = imgSrc;
    }
  }

  return { title, thumbnail, qualities };
}

function toExtractedMediaResult(
  parsed: { title: string | null; thumbnail: string | null; qualities: ParsedQuality[] },
  targetUrl: string,
  platform: SupportedPlatform
): ExtractedMediaResult {
  const videos = parsed.qualities
    .filter((q) => q.mode === 'video')
    .sort((a, b) => (b.height || 0) - (a.height || 0));
  const audios = parsed.qualities.filter((q) => q.mode === 'audio');
  const images = parsed.qualities.filter((q) => q.mode === 'image');

  const formats: ExtractedFormat[] = [];

  if (videos.length > 0) {
    const top = videos[0];
    formats.push({
      id: 'original-best',
      label: top.label.includes('الجودة الأصلية الأعلى')
        ? top.label
        : `الجودة الأصلية الأعلى (${top.label})`,
      height: top.height,
      width: null,
      fps: null,
      ext: top.format || 'mp4',
      vcodec: 'h264',
      acodec: 'aac',
      tbr: null,
      filesize: top.size,
      hasVideo: true,
      hasAudio: top.hasAudio ?? true,
      isOriginalBest: true,
      directUrl: top.url,
      clientHint: 'default',
      mode: 'video',
    });
    videos.forEach((v, idx) => {
      formats.push({
        id: `vid-${idx}`,
        label: v.label,
        height: v.height,
        width: null,
        fps: null,
        ext: v.format || 'mp4',
        vcodec: 'h264',
        acodec: 'aac',
        tbr: null,
        filesize: v.size,
        hasVideo: true,
        hasAudio: v.hasAudio ?? true,
        isOriginalBest: false,
        directUrl: v.url,
        clientHint: 'default',
        mode: 'video',
      });
    });
  }

  audios.forEach((a, idx) => {
    formats.push({
      id: `aud-${idx}`,
      label: a.label || 'تحميل الصوت MP3',
      height: null,
      width: null,
      fps: null,
      ext: a.format || 'mp3',
      vcodec: null,
      acodec: 'mp3',
      tbr: 192,
      filesize: a.size,
      hasVideo: false,
      hasAudio: true,
      isOriginalBest: formats.length === 0 && idx === 0,
      directUrl: a.url,
      bitrate: 192,
      clientHint: 'default',
      mode: 'audio',
    });
  });

  images.forEach((img, idx) => {
    formats.push({
      id: `img-${idx}`,
      label: img.label || 'الصورة الأصلية الأعلى',
      height: img.height,
      width: null,
      fps: null,
      ext: img.format || 'jpg',
      vcodec: null,
      acodec: null,
      tbr: null,
      filesize: img.size,
      hasVideo: false,
      hasAudio: false,
      isOriginalBest: formats.length === 0 && idx === 0,
      directUrl: img.url,
      clientHint: 'default',
      mode: 'image',
    });
  });

  const mediaType: ExtractedMode =
    videos.length > 0 ? 'video' : audios.length > 0 ? 'audio' : 'image';

  return {
    id: `${platform}-${Date.now()}`,
    title: parsed.title || `وسائط ${displayPlatformName(platform)}`,
    thumbnail: parsed.thumbnail,
    duration: 0,
    uploader: displayPlatformName(platform),
    webpage_url: targetUrl,
    extractor: displayPlatformName(platform),
    mediaType,
    formats,
  };
}

interface ProviderAttemptOutcome {
  id: string;
  ok: boolean;
  blocked: boolean;
  reason?: ProviderFailureReason;
  result?: ExtractedMediaResult;
}

async function runCobaltProvider(
  provider: ProviderEntry,
  targetUrl: string,
  platform: SupportedPlatform,
  signal: AbortSignal
): Promise<ProviderAttemptOutcome> {
  const endpoint = process.env.COBALT_API_URL?.trim();
  if (!endpoint) {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }
  const validEndpoint = await validatePublicHttpUrl(endpoint);
  if (!validEndpoint) {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }

  const { response, finalUrl } = await safeFetch(validEndpoint.toString(), {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(process.env.COBALT_API_KEY?.trim()
        ? { Authorization: `Api-Key ${process.env.COBALT_API_KEY.trim()}` }
        : {}),
    },
    body: JSON.stringify({
      url: targetUrl,
      videoQuality: 'max',
      audioFormat: 'mp3',
    }),
    signal,
  });

  if (isAdOrForeignHost(new URL(finalUrl).hostname)) {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }

  let rawText = '';
  try {
    rawText = await readResponseTextLimited(response);
  } catch {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }
  const blockReason = response.ok ? null : classifyBlockReason(response.status, rawText);
  if (blockReason) {
    return { id: provider.id, ok: false, blocked: true, reason: blockReason };
  }
  if (!response.ok) {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }

  let data: {
    status?: string;
    url?: string;
    filename?: string;
    picker?: Array<{ type?: string; url?: string; thumb?: string }>;
  };
  try {
    data = JSON.parse(rawText);
  } catch {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }

  const qualities: ParsedQuality[] = [];
  if ((data.status === 'tunnel' || data.status === 'redirect') && data.url) {
    const validMedia = await validatePublicHttpUrl(data.url);
    if (validMedia && !isAdOrForeignHost(validMedia.hostname)) {
      const info = inferFormat(validMedia.toString(), data.filename || '');
      qualities.push({
        label: 'الجودة الأصلية الأعلى (MP4)',
        format: info.ext,
        url: validMedia.toString(),
        height: info.height,
        mode: info.mode,
        size: null,
      });
    }
  } else if (data.status === 'picker' && Array.isArray(data.picker)) {
    for (let i = 0; i < data.picker.length; i++) {
      const item = data.picker[i];
      if (!item?.url) continue;
      const validMedia = await validatePublicHttpUrl(item.url);
      if (!validMedia || isAdOrForeignHost(validMedia.hostname)) continue;
      const mode: ExtractedMode = item.type === 'photo' ? 'image' : 'video';
      qualities.push({
        label: mode === 'image' ? `صورة أصلية #${i + 1}` : `جودة أصلية #${i + 1} (MP4)`,
        format: mode === 'image' ? 'jpg' : 'mp4',
        url: validMedia.toString(),
        height: null,
        mode,
        size: null,
      });
    }
  }

  if (!qualities.length) {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }
  return {
    id: provider.id,
    ok: true,
    blocked: false,
    result: toExtractedMediaResult(
      {
        title: data.filename || null,
        thumbnail: data.picker?.[0]?.thumb || null,
        qualities,
      },
      targetUrl,
      platform
    ),
  };
}

async function runLoaderProvider(
  provider: ProviderEntry,
  targetUrl: string,
  platform: SupportedPlatform,
  signal: AbortSignal
): Promise<ProviderAttemptOutcome> {
  const endpoint = `https://p.oceansaver.in/ajax/download.php?format=720&url=${encodeURIComponent(
    targetUrl
  )}`;
  const { response } = await safeFetch(endpoint, {
    method: 'GET',
    headers: {
      'User-Agent': DESKTOP_UA,
      Accept: 'application/json',
      Referer: provider.url,
    },
    signal,
  });

  let text = '';
  try {
    text = await readResponseTextLimited(response);
  } catch {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }
  const blockReason = response.ok ? null : classifyBlockReason(response.status, text);
  if (blockReason) {
    return { id: provider.id, ok: false, blocked: true, reason: blockReason };
  }
  if (!response.ok) {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }

  let json: {
    success?: boolean;
    id?: string;
    title?: string;
    info?: { image?: string };
    download_url?: string;
  };
  try {
    json = JSON.parse(text);
  } catch {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }
  if (!json.success) {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }

  if (json.download_url) {
    const validMedia = await validatePublicHttpUrl(json.download_url);
    if (validMedia && !isAdOrForeignHost(validMedia.hostname)) {
      return {
        id: provider.id,
        ok: true,
        blocked: false,
        result: toExtractedMediaResult(
          {
            title: json.title || null,
            thumbnail: json.info?.image || null,
            qualities: [
              {
                label: '720p HD (MP4)',
                format: 'mp4',
                url: validMedia.toString(),
                height: 720,
                mode: 'video',
                size: null,
              },
            ],
          },
          targetUrl,
          platform
        ),
      };
    }
  }

  return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
}

async function runFormOrAjaxProvider(
  provider: ProviderEntry,
  targetUrl: string,
  platform: SupportedPlatform,
  signal: AbortSignal
): Promise<ProviderAttemptOutcome> {
  const origin = new URL(provider.url).origin;
  const ua = platform === 'tiktok' ? MOBILE_UA : DESKTOP_UA;

  const { response: landingRes, finalUrl, cookies } = await safeFetch(
    provider.url,
    {
      method: 'GET',
      headers: {
        'User-Agent': ua,
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ar,en-US;q=0.9',
      },
      signal,
    },
    3,
    { forwardCookiesOnRedirect: true }
  );

  // Reject foreign/ad redirects safely without misclassifying them as HTTP block/rate-limit
  if (isAdOrForeignHost(new URL(finalUrl).hostname)) {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }

  let landingHtml = '';
  try {
    landingHtml = await readResponseTextLimited(landingRes);
  } catch {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }
  const landingBlock = classifyBlockReason(landingRes.status, landingHtml);
  if (landingBlock) {
    return { id: provider.id, ok: false, blocked: true, reason: landingBlock };
  }
  if (!landingRes.ok) {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }

  const $ = cheerio.load(landingHtml);
  const hiddenFields: Record<string, string> = {};
  $('form input[type="hidden"]').each((_, el) => {
    const name = $(el).attr('name');
    const val = $(el).attr('value') || '';
    if (name && val) hiddenFields[name] = val;
  });

  if (provider.tokenSelectors) {
    for (const sel of provider.tokenSelectors) {
      const val = $(sel).attr('value') || $(sel).attr('content');
      const name = $(sel).attr('name') || 'token';
      if (val && !hiddenFields[name]) hiddenFields[name] = val;
    }
  }

  const actions = new Set<string>(provider.actionUrls || []);
  $('form[action]').each((_, el) => {
    const act = $(el).attr('action');
    if (act) {
      try {
        const resolved = new URL(act, finalUrl);
        if (!isAdOrForeignHost(resolved.hostname)) {
          actions.add(resolved.toString());
        }
      } catch {
        // ignore
      }
    }
  });

  if (actions.size === 0) {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }

  const firstForm = $('form').first();
  const detectedFormMethod = (firstForm.attr('method') || '').toUpperCase() === 'GET' ? 'GET' : 'POST';
  const detectedUrlField =
    firstForm
      .find('input[type="url"], input[name="url"], input[name="URL"], input[name="video"], input[name="q"]')
      .first()
      .attr('name') || '';
  const fieldName = detectedUrlField || provider.urlFields?.[0] || 'url';
  const csrfHeader = hiddenFields['csrf-token'] || hiddenFields['_token'];
  let blockReason: BlockReason | null = null;
  let sawTimeout = false;
  let sawOtherHttp = false;

  const boundedActions = Array.from(actions).slice(0, 2);
  for (const actionUrl of boundedActions) {
    if (signal.aborted) {
      sawTimeout = true;
      break;
    }

    const isJsonApi = /\/api\/(?:convert|downloader)|\/tasks$/i.test(actionUrl);
    const headers: Record<string, string> = {
      'User-Agent': ua,
      Accept: 'application/json,text/html,*/*;q=0.8',
      'Accept-Language': 'ar,en-US;q=0.9',
      Origin: origin,
      Referer: provider.url,
      'X-Requested-With': 'XMLHttpRequest',
      ...(cookies ? { Cookie: cookies } : {}),
      ...(csrfHeader ? { 'X-CSRF-TOKEN': csrfHeader } : {}),
    };

    let fetchUrl = actionUrl;
    let fetchMethod: 'GET' | 'POST' = !isJsonApi && detectedFormMethod === 'GET' ? 'GET' : 'POST';
    let body: string | undefined;
    if (fetchMethod === 'GET') {
      const params = new URLSearchParams(hiddenFields);
      params.set(fieldName, targetUrl);
      fetchUrl = `${actionUrl}${actionUrl.includes('?') ? '&' : '?'}${params.toString()}`;
      delete headers['Origin'];
      delete headers['X-Requested-With'];
    } else if (isJsonApi) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({ ...hiddenFields, [fieldName]: targetUrl });
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      const params = new URLSearchParams(hiddenFields);
      params.set(fieldName, targetUrl);
      body = params.toString();
    }

    let postRes: Response | null = null;
    let postFinalUrl = fetchUrl;
    try {
      const fetched = await safeFetch(fetchUrl, {
        method: fetchMethod,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal,
      });
      postRes = fetched.response;
      postFinalUrl = fetched.finalUrl;
    } catch (err) {
      if (isAbortError(err, signal)) sawTimeout = true;
      continue;
    }

    if (!postRes) continue;
    if (isAdOrForeignHost(new URL(postFinalUrl).hostname)) {
      continue;
    }

    let rawBody = '';
    try {
      rawBody = await readResponseTextLimited(postRes);
    } catch {
      continue;
    }
    const postBlock = classifyBlockReason(postRes.status, rawBody);
    if (postBlock) {
      blockReason = blockReason || postBlock;
      continue;
    }
    if (!postRes.ok) {
      sawOtherHttp = true;
      continue;
    }

    // Never treat an untouched full HTML homepage redirect as extraction success
    const parsed = extractQualitiesFromPayload(rawBody, provider.url);
    if (!parsed.qualities.length) continue;

    const safeQualities: ParsedQuality[] = [];
    for (const q of parsed.qualities) {
      const validMedia = await validatePublicHttpUrl(q.url);
      if (!validMedia || isAdOrForeignHost(validMedia.hostname)) continue;
      safeQualities.push({ ...q, url: validMedia.toString() });
    }

    if (safeQualities.length > 0) {
      return {
        id: provider.id,
        ok: true,
        blocked: false,
        result: toExtractedMediaResult(
          { ...parsed, qualities: safeQualities },
          targetUrl,
          platform
        ),
      };
    }
  }

  if (blockReason) {
    return { id: provider.id, ok: false, blocked: true, reason: blockReason };
  }
  return {
    id: provider.id,
    ok: false,
    blocked: false,
    reason: sawTimeout ? 'timeout' : sawOtherHttp ? 'otherFailed' : 'parseFailed',
  };
}

async function resolveTikWmMediaUrl(raw?: string): Promise<string | null> {
  if (!raw || typeof raw !== 'string') return null;
  let abs: string;
  try {
    abs = new URL(raw.trim(), 'https://www.tikwm.com').toString();
  } catch {
    return null;
  }
  const valid = await validatePublicHttpUrl(abs);
  if (!valid || valid.protocol !== 'https:' || isAdOrForeignHost(valid.hostname)) {
    return null;
  }
  if (!isDirectMediaCandidateUrl(valid.toString(), 'www.tikwm.com')) {
    const probed = await probeRemoteIsMedia(valid.toString(), 1800);
    // Reject only confirmed HTML/foreign pages; tolerate CDNs that do not support HEAD
    if (probed === 'html') {
      return null;
    }
  }
  return sanitizeHttpsUrlOrNull(valid.toString());
}

async function runTikWmProvider(
  provider: ProviderEntry,
  targetUrl: string,
  platform: SupportedPlatform,
  signal: AbortSignal
): Promise<ProviderAttemptOutcome> {
  const endpoint = 'https://www.tikwm.com/api/';
  const body = new URLSearchParams({ url: targetUrl, hd: '1' }).toString();

  const { response, finalUrl } = await safeFetch(endpoint, {
    method: 'POST',
    headers: {
      'User-Agent': DESKTOP_UA,
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Referer: 'https://www.tikwm.com/',
    },
    body,
    signal,
  });

  if (isAdOrForeignHost(new URL(finalUrl).hostname)) {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }

  let text = '';
  try {
    text = await readResponseTextLimited(response);
  } catch {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }
  const blockReason = response.ok ? null : classifyBlockReason(response.status, text);
  if (blockReason) {
    return { id: provider.id, ok: false, blocked: true, reason: blockReason };
  }
  if (!response.ok) {
    return { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' };
  }

  let json: {
    code?: number;
    msg?: string;
    data?: {
      title?: string;
      cover?: string;
      origin_cover?: string;
      duration?: number;
      author?: { nickname?: string; unique_id?: string };
      hdplay?: string;
      play?: string;
      music?: string;
      images?: string[];
      hd_size?: number;
      size?: number;
    };
  };
  try {
    json = JSON.parse(text);
  } catch {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }

  if (json.code !== 0 || !json.data) {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }

  const d = json.data;
  const qualities: ParsedQuality[] = [];

  if (Array.isArray(d.images) && d.images.length > 0) {
    const resolvedImages = await Promise.all(
      d.images.slice(0, 12).map((img) => resolveTikWmMediaUrl(img))
    );
    resolvedImages.forEach((imgUrl, idx) => {
      if (imgUrl) {
        qualities.push({
          label: `صورة أصلية #${idx + 1}`,
          format: 'jpg',
          url: imgUrl,
          height: null,
          mode: 'image',
          size: null,
        });
      }
    });
  } else {
    const [hdUrl, sdUrl, musicUrl] = await Promise.all([
      resolveTikWmMediaUrl(d.hdplay),
      resolveTikWmMediaUrl(d.play),
      resolveTikWmMediaUrl(d.music),
    ]);

    if (hdUrl) {
      qualities.push({
        label: '1080p HD بدون علامة مائية (MP4)',
        format: 'mp4',
        url: hdUrl,
        height: 1080,
        mode: 'video',
        size: d.hd_size && d.hd_size > 0 ? d.hd_size : null,
      });
    }
    if (sdUrl && sdUrl !== hdUrl) {
      qualities.push({
        label: 'بدون علامة مائية (MP4)',
        format: 'mp4',
        url: sdUrl,
        height: 720,
        mode: 'video',
        size: d.size && d.size > 0 ? d.size : null,
      });
    }
    if (musicUrl) {
      qualities.push({
        label: 'تحميل الصوت الأصلي MP3',
        format: 'mp3',
        url: musicUrl,
        height: null,
        mode: 'audio',
        size: null,
      });
    }
  }

  if (!qualities.length) {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }

  const thumb =
    (d.origin_cover && /^https?:\/\//i.test(d.origin_cover) && d.origin_cover) ||
    (d.cover && /^https?:\/\//i.test(d.cover) && d.cover) ||
    null;

  const built = toExtractedMediaResult(
    {
      title: d.title?.trim() || null,
      thumbnail: thumb,
      qualities,
    },
    targetUrl,
    platform
  );
  if (d.duration && d.duration > 0) built.duration = d.duration;
  if (d.author?.nickname || d.author?.unique_id) {
    built.uploader = d.author.nickname || d.author.unique_id || 'TikTok';
  }

  return { id: provider.id, ok: true, blocked: false, result: built };
}

// ── Documented public JSON APIs (verified live 2026-12-27) ──────────────────
// Honest User-Agent, no cookies, no account, no challenge bypass. Media URLs
// are allow-listed to the platform CDN and re-validated through urlGuard, so
// the file itself is downloaded by the browser from the source CDN and never
// passes through Vercel.
const JSON_API_UA = 'MasterPro/1.0 (+https://master-pro-dusky.vercel.app)';
const JSON_API_TIMEOUT_MS = 6500;
// Providers proven to return direct media go first, ahead of legacy form sites.
const PROVEN_PROVIDER_IDS = ['tw-10', 'tw-11', 'pi-10', 'pi-11', 'pi-12', 'ig-08', 'ig-09', 'ig-10', 'ig-11', 'yt-07', 'yt-08', 'fb-11', 'fb-12', 'shared-03'];

async function fetchProviderJson(
  provider: ProviderEntry,
  endpoint: string,
  signal: AbortSignal,
  extraHeaders: Record<string, string> = {},
  postJsonBody?: unknown
): Promise<{ ok: true; data: unknown } | { ok: false; outcome: ProviderAttemptOutcome }> {
  const { response, finalUrl } = await safeFetch(endpoint, {
    method: postJsonBody === undefined ? 'GET' : 'POST',
    headers: {
      'User-Agent': JSON_API_UA,
      Accept: 'application/json',
      ...(postJsonBody === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...extraHeaders,
    },
    body: postJsonBody === undefined ? undefined : JSON.stringify(postJsonBody),
    signal,
  });
  if (isAdOrForeignHost(new URL(finalUrl).hostname)) {
    return { ok: false, outcome: { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' } };
  }
  let rawText = '';
  try {
    rawText = await readResponseTextLimited(response);
  } catch {
    return { ok: false, outcome: { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' } };
  }
  const blockReason = response.ok ? null : classifyBlockReason(response.status, rawText);
  if (blockReason) {
    return { ok: false, outcome: { id: provider.id, ok: false, blocked: true, reason: blockReason } };
  }
  if (response.status === 401 || response.status === 429) {
    return { ok: false, outcome: { id: provider.id, ok: false, blocked: true, reason: 'http429' } };
  }
  if (!response.ok) {
    return { ok: false, outcome: { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' } };
  }
  try {
    return { ok: true, data: JSON.parse(rawText) };
  } catch {
    return { ok: false, outcome: { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' } };
  }
}

async function validatedCdnUrl(
  raw: unknown,
  allowedDomains: string[]
): Promise<string | null> {
  if (typeof raw !== 'string' || !raw.startsWith('https://')) return null;
  const valid = await validatePublicHttpUrl(raw);
  if (!valid || valid.protocol !== 'https:') return null;
  if (!allowedDomains.some((d) => isExactHostOrSubdomain(valid.hostname, d))) return null;
  if (isAdOrForeignHost(valid.hostname)) return null;
  return valid.toString();
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

async function runFxTwitterProvider(
  provider: ProviderEntry,
  targetUrl: string,
  platform: SupportedPlatform,
  signal: AbortSignal
): Promise<ProviderAttemptOutcome> {
  const statusId = /\/status(?:es)?\/(\d{5,25})(?:[/?#]|$)/.exec(targetUrl)?.[1];
  if (!statusId) return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  const fetched = await fetchProviderJson(
    provider,
    `https://api.fxtwitter.com/2/status/${statusId}`,
    signal
  );
  if (!fetched.ok) return fetched.outcome;
  const status = asRecord(asRecord(fetched.data).status);
  const media = asRecord(status.media);
  const qualities: ParsedQuality[] = [];
  let thumbnail: string | null = null;
  let duration: number | null = null;
  for (const videoRaw of asArray(media.videos)) {
    const video = asRecord(videoRaw);
    duration = duration ?? asNumber(video.duration);
    thumbnail = thumbnail ?? (await validatedCdnUrl(video.thumbnail_url, ['pbs.twimg.com']));
    for (const formatRaw of asArray(video.formats)) {
      const format = asRecord(formatRaw);
      if (asString(format.container)?.toLowerCase() !== 'mp4') continue;
      const url = await validatedCdnUrl(format.url, ['video.twimg.com']);
      if (!url) continue;
      const dims = /\/(\d{2,5})x(\d{2,5})\//.exec(url);
      const height = dims ? Number(dims[2]) : null;
      qualities.push({
        label: height ? `${height}p (MP4)` : 'جودة متاحة (MP4)',
        format: 'mp4',
        url,
        height,
        mode: 'video',
        size: null,
        hasAudio: true,
      });
    }
  }
  if (!qualities.length) {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }
  const author = asRecord(status.author);
  const built = toExtractedMediaResult(
    { title: asString(status.text)?.slice(0, 140) || null, thumbnail, qualities },
    targetUrl,
    platform
  );
  if (duration) built.duration = Math.round(duration);
  const handle = asString(author.screen_name);
  if (handle) built.uploader = `@${handle}`;
  return { id: provider.id, ok: true, blocked: false, result: built };
}

async function runPinterestWidgetProvider(
  provider: ProviderEntry,
  targetUrl: string,
  platform: SupportedPlatform,
  signal: AbortSignal
): Promise<ProviderAttemptOutcome> {
  const pinId = /\/pin\/(\d{5,25})(?:[/?#]|$)/.exec(targetUrl)?.[1];
  if (!pinId) return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  const fetched = await fetchProviderJson(
    provider,
    `https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=${pinId}&sub=www&base_scheme=https`,
    signal
  );
  if (!fetched.ok) return fetched.outcome;
  const pin = asRecord(asArray(asRecord(fetched.data).data)[0]);
  if (asString(pin.error)) {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }
  const qualities: ParsedQuality[] = [];
  let durationMs: number | null = null;
  const videoList = asRecord(asRecord(pin.videos).video_list);
  for (const [key, variantRaw] of Object.entries(videoList)) {
    const variant = asRecord(variantRaw);
    const rawUrl = asString(variant.url);
    if (!rawUrl || !/\.mp4(?:\?|$)/i.test(rawUrl)) continue; // skip HLS playlists
    const url = await validatedCdnUrl(rawUrl, ['pinimg.com']);
    if (!url) continue;
    const height = asNumber(variant.height);
    durationMs = durationMs ?? asNumber(variant.duration);
    qualities.push({
      label: height ? `${height}p (MP4)` : `جودة ${key.replace(/^V_/, '')} (MP4)`,
      format: 'mp4',
      url,
      height,
      mode: 'video',
      size: null,
      hasAudio: true,
    });
  }
  const images = asRecord(pin.images);
  const originalImage = asRecord(images.orig);
  const thumbnail = await validatedCdnUrl(originalImage.url, ['pinimg.com']);
  if (!qualities.length && thumbnail) {
    qualities.push({
      label: 'الصورة الأصلية الأعلى',
      format: 'jpg',
      url: thumbnail,
      height: asNumber(originalImage.height),
      mode: 'image',
      size: null,
    });
  }
  if (!qualities.length) {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }
  const built = toExtractedMediaResult(
    {
      title: asString(pin.title) || asString(pin.description)?.slice(0, 140) || null,
      thumbnail,
      qualities,
    },
    targetUrl,
    platform
  );
  if (durationMs) built.duration = Math.round(durationMs / 1000);
  const pinner = asRecord(pin.pinner);
  const pinnerName = asString(pinner.full_name) || asString(pinner.username);
  if (pinnerName) built.uploader = pinnerName;
  return { id: provider.id, ok: true, blocked: false, result: built };
}

async function runSocialTapProvider(
  provider: ProviderEntry,
  targetUrl: string,
  platform: SupportedPlatform,
  signal: AbortSignal
): Promise<ProviderAttemptOutcome> {
  const apiKey = process.env.SOCIALTAP_API_KEY?.trim();
  const headers: Record<string, string> = apiKey ? { 'x-api-key': apiKey } : {};
  const qualities: ParsedQuality[] = [];
  let title: string | null = null;
  let thumbnail: string | null = null;
  let durationSec: number | null = null;
  let uploader: string | null = null;

  if (platform === 'instagram') {
    const fetched = await fetchProviderJson(
      provider,
      `https://socialtap.dev/v1/instagram/post?url=${encodeURIComponent(targetUrl)}`,
      signal,
      headers
    );
    if (!fetched.ok) return fetched.outcome;
    const data = asRecord(asRecord(fetched.data).data);
    title = asString(data.caption)?.slice(0, 140) || null;
    const durationMs = asNumber(data.duration_ms);
    durationSec = durationMs ? Math.round(durationMs / 1000) : null;
    uploader = asString(asRecord(data.author).username);
    thumbnail = await validatedCdnUrl(data.thumbnail_url, ['cdninstagram.com', 'fbcdn.net']);
    for (const itemRaw of asArray(data.media)) {
      const item = asRecord(itemRaw);
      const url = await validatedCdnUrl(item.url, ['cdninstagram.com', 'fbcdn.net']);
      if (!url) continue;
      const isVideo = asString(item.type)?.toLowerCase() === 'video';
      const height = asNumber(item.height);
      qualities.push({
        label: isVideo
          ? height
            ? `${height}p (MP4)`
            : 'جودة متاحة (MP4)'
          : 'الصورة الأصلية الأعلى',
        format: isVideo ? 'mp4' : 'jpg',
        url,
        height,
        mode: isVideo ? 'video' : 'image',
        size: asNumber(item.size_bytes),
        hasAudio: isVideo ? true : undefined,
      });
    }
  } else if (platform === 'youtube') {
    const fetched = await fetchProviderJson(
      provider,
      `https://socialtap.dev/v1/youtube/download?url=${encodeURIComponent(targetUrl)}`,
      signal,
      headers
    );
    if (!fetched.ok) return fetched.outcome;
    const data = asRecord(asRecord(fetched.data).data);
    title = asString(data.title);
    const durationMs = asNumber(data.duration_ms);
    durationSec = durationMs ? Math.round(durationMs / 1000) : null;
    uploader = asString(asRecord(data.channel).name);
    thumbnail = await validatedCdnUrl(data.thumbnail_url, ['ytimg.com', 'ggpht.com']);
    for (const fileRaw of asArray(data.files)) {
      const file = asRecord(fileRaw);
      const url = await validatedCdnUrl(file.url, ['googlevideo.com']);
      if (!url) continue;
      const type = asString(file.type)?.toLowerCase();
      const height = asNumber(file.height);
      const ext = (asString(file.container) || (type === 'audio' ? 'm4a' : 'mp4')).toLowerCase();
      if (type === 'audio') {
        qualities.push({
          label: `تحميل الصوت (${ext.toUpperCase()})`,
          format: ext,
          url,
          height: null,
          mode: 'audio',
          size: asNumber(file.size_bytes),
        });
      } else {
        const videoOnly = file.is_video_only === true;
        qualities.push({
          label: `${height ? `${height}p` : 'جودة متاحة'} (${ext.toUpperCase()})${videoOnly ? ' — بدون صوت' : ''}`,
          format: ext,
          url,
          height,
          mode: 'video',
          size: asNumber(file.size_bytes),
          hasAudio: !videoOnly,
        });
      }
    }
  } else {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }

  if (!qualities.length) {
    return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
  }
  const built = toExtractedMediaResult({ title, thumbnail, qualities }, targetUrl, platform);
  if (durationSec) built.duration = durationSec;
  if (uploader) built.uploader = uploader;
  return { id: provider.id, ok: true, blocked: false, result: built };
}

async function fetchProviderText(
  provider: ProviderEntry,
  endpoint: string,
  signal: AbortSignal,
  postFormBody?: string
): Promise<{ ok: true; text: string; finalUrl: string } | { ok: false; outcome: ProviderAttemptOutcome }> {
  const { response, finalUrl } = await safeFetch(endpoint, {
    method: postFormBody === undefined ? 'GET' : 'POST',
    headers: {
      'User-Agent': JSON_API_UA,
      Accept: 'text/html,application/xhtml+xml',
      ...(postFormBody === undefined
        ? {}
        : { 'Content-Type': 'application/x-www-form-urlencoded' }),
    },
    body: postFormBody,
    signal,
  });
  if (isAdOrForeignHost(new URL(finalUrl).hostname)) {
    return { ok: false, outcome: { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' } };
  }
  let text = '';
  try {
    text = await readResponseTextLimited(response);
  } catch {
    return { ok: false, outcome: { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' } };
  }
  const blockReason = response.ok ? null : classifyBlockReason(response.status, text);
  if (blockReason) {
    return { ok: false, outcome: { id: provider.id, ok: false, blocked: true, reason: blockReason } };
  }
  if (response.status === 401 || response.status === 429) {
    return { ok: false, outcome: { id: provider.id, ok: false, blocked: true, reason: 'http429' } };
  }
  if (!response.ok) {
    return { ok: false, outcome: { id: provider.id, ok: false, blocked: false, reason: 'otherFailed' } };
  }
  return { ok: true, text, finalUrl };
}

function failOutcome(provider: ProviderEntry): ProviderAttemptOutcome {
  return { id: provider.id, ok: false, blocked: false, reason: 'parseFailed' };
}

async function runCeddsFbProvider(provider: ProviderEntry, targetUrl: string, platform: SupportedPlatform, signal: AbortSignal): Promise<ProviderAttemptOutcome> {
  const fetched = await fetchProviderJson(provider, `https://cedds-api.duckdns.org/downloader/fbdl?url=${encodeURIComponent(targetUrl)}`, signal);
  if (!fetched.ok) return fetched.outcome;
  const answer = asRecord(asRecord(fetched.data).answer);
  const url = await validatedCdnUrl(answer.url, ['fbcdn.net']);
  if (!url) return failOutcome(provider);
  const heightMatch = /(\d{3,4})p/.exec(url);
  const built = toExtractedMediaResult({
    title: asString(answer.title),
    thumbnail: await validatedCdnUrl(answer.thumbnail, ['fbcdn.net']),
    qualities: [{ label: 'جودة متاحة (MP4)', format: 'mp4', url, height: heightMatch ? Number(heightMatch[1]) : null, mode: 'video', size: null, hasAudio: true }],
  }, targetUrl, platform);
  return { id: provider.id, ok: true, blocked: false, result: built };
}

async function runFbDownsProvider(provider: ProviderEntry, targetUrl: string, platform: SupportedPlatform, signal: AbortSignal): Promise<ProviderAttemptOutcome> {
  const fetched = await fetchProviderJson(provider, 'https://fbdowns.com/api/scrape', signal, {}, { url: targetUrl });
  if (!fetched.ok) return fetched.outcome;
  const qualities: ParsedQuality[] = [];
  for (const itemRaw of asArray(asRecord(fetched.data).video)) {
    const item = asRecord(itemRaw);
    const url = await validatedCdnUrl(item.direct_url, ['fbcdn.net']);
    if (!url) continue;
    // Provider height label is unreliable; derive from the CDN tag when present.
    const heightMatch = /(\d{3,4})p/.exec(url);
    qualities.push({ label: 'جودة متاحة (MP4)', format: 'mp4', url, height: heightMatch ? Number(heightMatch[1]) : null, mode: 'video', size: null, hasAudio: true });
  }
  if (!qualities.length) return failOutcome(provider);
  const built = toExtractedMediaResult({ title: null, thumbnail: null, qualities }, targetUrl, platform);
  return { id: provider.id, ok: true, blocked: false, result: built };
}

async function runDrummerduckIgProvider(provider: ProviderEntry, targetUrl: string, platform: SupportedPlatform, signal: AbortSignal): Promise<ProviderAttemptOutcome> {
  const fetched = await fetchProviderJson(provider, `https://download-instagram-video.drummerduck.com/api/extract?url=${encodeURIComponent(targetUrl)}`, signal);
  if (!fetched.ok) return fetched.outcome;
  const data = asRecord(asRecord(fetched.data).data);
  const qualities: ParsedQuality[] = [];
  let thumbnail: string | null = null;
  for (const mediaRaw of asArray(data.media)) {
    const media = asRecord(mediaRaw);
    thumbnail = thumbnail ?? (await validatedCdnUrl(media.poster, ['cdninstagram.com', 'fbcdn.net']));
    const variants = asArray(media.variants)
      .map((v) => asRecord(v))
      .sort((a, b) => (asNumber(b.bitrate) || 0) - (asNumber(a.bitrate) || 0));
    for (const variant of variants) {
      const url = await validatedCdnUrl(variant.url, ['cdninstagram.com', 'fbcdn.net']);
      if (!url) continue;
      const height = asNumber(variant.height) || asNumber(media.height);
      qualities.push({ label: height ? `${height}p (MP4)` : 'جودة متاحة (MP4)', format: 'mp4', url, height, mode: 'video', size: asNumber(variant.size), hasAudio: true });
    }
  }
  thumbnail = thumbnail ?? (await validatedCdnUrl(data.thumbnail, ['cdninstagram.com', 'fbcdn.net']));
  if (!qualities.length) return failOutcome(provider);
  const built = toExtractedMediaResult({ title: asString(data.text)?.slice(0, 140) || null, thumbnail, qualities }, targetUrl, platform);
  return { id: provider.id, ok: true, blocked: false, result: built };
}

function igShortcode(targetUrl: string): string | null {
  return /\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]{5,30})(?:[/?#]|$)/.exec(targetUrl)?.[1] || null;
}

async function runOgInstagramProvider(provider: ProviderEntry, targetUrl: string, platform: SupportedPlatform, signal: AbortSignal): Promise<ProviderAttemptOutcome> {
  const code = igShortcode(targetUrl);
  if (!code) return failOutcome(provider);
  const fetched = await fetchProviderText(provider, `https://www.oginstagram.com/reel/${code}/`, signal);
  if (!fetched.ok) return fetched.outcome;
  const $ = cheerio.load(fetched.text);
  const ogVideo = $('meta[property="og:video"]').attr('content') || $('meta[property="og:video:url"]').attr('content');
  if (!ogVideo) return failOutcome(provider);
  // Resolve the offload redirect server-side (HEAD only) so the browser gets
  // the final CDN URL, whose CORS allows direct download.
  let finalUrl = ogVideo;
  try {
    const resolved = await safeFetch(ogVideo, { method: 'HEAD', headers: { 'User-Agent': JSON_API_UA }, signal });
    finalUrl = resolved.finalUrl;
    await resolved.response.body?.cancel().catch(() => {});
  } catch {
    return failOutcome(provider);
  }
  const url = await validatedCdnUrl(finalUrl, ['cdninstagram.com', 'fbcdn.net']);
  if (!url) return failOutcome(provider);
  const height = Number($('meta[property="og:video:height"]').attr('content')) || null;
  const built = toExtractedMediaResult({
    title: $('meta[property="og:title"]').attr('content')?.slice(0, 140) || null,
    thumbnail: await validatedCdnUrl($('meta[property="og:image"]').attr('content'), ['cdninstagram.com', 'fbcdn.net', 'oginstagram.com']),
    qualities: [{ label: height ? `${height}p (MP4)` : 'جودة متاحة (MP4)', format: 'mp4', url, height, mode: 'video', size: null, hasAudio: true }],
  }, targetUrl, platform);
  return { id: provider.id, ok: true, blocked: false, result: built };
}

async function runIgEmbedProvider(provider: ProviderEntry, targetUrl: string, platform: SupportedPlatform, signal: AbortSignal): Promise<ProviderAttemptOutcome> {
  const code = igShortcode(targetUrl);
  if (!code) return failOutcome(provider);
  const fetched = await fetchProviderText(provider, `https://www.instagram.com/reel/${code}/embed/`, signal);
  if (!fetched.ok) return fetched.outcome;
  // Embedded JSON is deeply escaped; unescape then pull the first video_url.
  const unescaped = fetched.text.replace(/\\+\//g, '/').replace(/\\+"/g, '"').replace(/\\u0026/g, '&');
  const match = /"video_url":"(https:\/\/[^"]+)"/.exec(unescaped);
  if (!match) return failOutcome(provider);
  const url = await validatedCdnUrl(match[1], ['cdninstagram.com', 'fbcdn.net']);
  if (!url) return failOutcome(provider);
  const dims = /"dimensions":\{"height":(\d+),"width":(\d+)\}/.exec(unescaped);
  const thumbMatch = /"display_url":"(https:\/\/[^"]+)"/.exec(unescaped);
  const built = toExtractedMediaResult({
    title: null,
    thumbnail: thumbMatch ? await validatedCdnUrl(thumbMatch[1], ['cdninstagram.com', 'fbcdn.net']) : null,
    qualities: [{ label: dims ? `${dims[1]}p (MP4)` : 'جودة متاحة (MP4)', format: 'mp4', url, height: dims ? Number(dims[1]) : null, mode: 'video', size: null, hasAudio: true }],
  }, targetUrl, platform);
  const durationMatch = /"video_duration":([\d.]+)/.exec(unescaped);
  if (durationMatch) built.duration = Math.round(Number(durationMatch[1]));
  return { id: provider.id, ok: true, blocked: false, result: built };
}

async function runNitterProvider(provider: ProviderEntry, targetUrl: string, platform: SupportedPlatform, signal: AbortSignal): Promise<ProviderAttemptOutcome> {
  const statusId = /\/status(?:es)?\/(\d{5,25})(?:[/?#]|$)/.exec(targetUrl)?.[1];
  if (!statusId) return failOutcome(provider);
  const fetched = await fetchProviderText(provider, `https://xcopy.uk/i/status/${statusId}`, signal);
  if (!fetched.ok) return fetched.outcome;
  const $ = cheerio.load(fetched.text);
  // Only the main post's video element, never reply media further down.
  const videoEl = $('video[data-url]').first();
  const rawUrl = videoEl.attr('data-url');
  if (!rawUrl) return failOutcome(provider);
  const url = await validatedCdnUrl(rawUrl, ['video.twimg.com']);
  if (!url) return failOutcome(provider);
  const dims = /\/(\d{2,5})x(\d{2,5})\//.exec(url);
  const built = toExtractedMediaResult({
    title: $('meta[property="og:description"]').attr('content')?.slice(0, 140) || null,
    thumbnail: await validatedCdnUrl(videoEl.attr('poster'), ['pbs.twimg.com']),
    qualities: [{ label: dims ? `${dims[2]}p (MP4)` : 'جودة متاحة (MP4)', format: 'mp4', url, height: dims ? Number(dims[2]) : null, mode: 'video', size: null, hasAudio: true }],
  }, targetUrl, platform);
  return { id: provider.id, ok: true, blocked: false, result: built };
}

async function runPinClipProvider(provider: ProviderEntry, targetUrl: string, platform: SupportedPlatform, signal: AbortSignal): Promise<ProviderAttemptOutcome> {
  const fetched = await fetchProviderJson(provider, 'https://pinclip.app/api/extract', signal, {}, { url: targetUrl });
  if (!fetched.ok) return fetched.outcome;
  const data = asRecord(fetched.data);
  const url = await validatedCdnUrl(data.videoUrl, ['pinimg.com']);
  if (!url) return failOutcome(provider);
  const height = asNumber(data.videoHeight);
  const built = toExtractedMediaResult({
    title: asString(data.title)?.slice(0, 140) || null,
    thumbnail: await validatedCdnUrl(data.thumbnail || data.imageUrl, ['pinimg.com']),
    qualities: [{ label: height ? `${height}p (MP4)` : 'جودة متاحة (MP4)', format: 'mp4', url, height, mode: 'video', size: null, hasAudio: true }],
  }, targetUrl, platform);
  return { id: provider.id, ok: true, blocked: false, result: built };
}

async function runPintoDownloadProvider(provider: ProviderEntry, targetUrl: string, platform: SupportedPlatform, signal: AbortSignal): Promise<ProviderAttemptOutcome> {
  const fetched = await fetchProviderText(provider, 'https://pintodownload.com/', signal, `pinterest_url=${encodeURIComponent(targetUrl)}`);
  if (!fetched.ok) return fetched.outcome;
  const $ = cheerio.load(fetched.text);
  const rawUrl = $('video[src]').first().attr('src') || $('a[href$=".mp4"]').first().attr('href');
  if (!rawUrl) return failOutcome(provider);
  const url = await validatedCdnUrl(rawUrl, ['pinimg.com']);
  if (!url) return failOutcome(provider);
  const built = toExtractedMediaResult({
    title: null,
    thumbnail: await validatedCdnUrl($('video[poster]').first().attr('poster'), ['pinimg.com']),
    qualities: [{ label: 'جودة متاحة (MP4)', format: 'mp4', url, height: null, mode: 'video', size: null, hasAudio: true }],
  }, targetUrl, platform);
  return { id: provider.id, ok: true, blocked: false, result: built };
}

async function runInvidiousProvider(provider: ProviderEntry, targetUrl: string, platform: SupportedPlatform, signal: AbortSignal): Promise<ProviderAttemptOutcome> {
  const videoId = /(?:[?&]v=|\/shorts\/|\/live\/|youtu\.be\/)([A-Za-z0-9_-]{11})(?:[/?&#]|$)/.exec(targetUrl)?.[1];
  if (!videoId) return failOutcome(provider);
  // Discover a public instance with API + CORS enabled; never hardcode trust
  // beyond the official instance list, and validate every URL via urlGuard.
  const listFetched = await fetchProviderJson(provider, 'https://api.invidious.io/instances.json?sort_by=health', signal);
  if (!listFetched.ok) return listFetched.outcome;
  let instanceUri: string | null = null;
  for (const entryRaw of asArray(listFetched.data)) {
    const entry = asArray(entryRaw);
    const info = asRecord(entry[1]);
    if (info.type === 'https' && info.api === true && info.cors === true) {
      const uri = asString(info.uri);
      if (uri && uri.startsWith('https://')) { instanceUri = uri.replace(/\/$/, ''); break; }
    }
  }
  if (!instanceUri) return failOutcome(provider);
  const instanceHost = new URL(instanceUri).hostname;
  const fetched = await fetchProviderJson(provider, `${instanceUri}/api/v1/videos/${videoId}`, signal);
  if (!fetched.ok) return fetched.outcome;
  const data = asRecord(fetched.data);
  const qualities: ParsedQuality[] = [];
  const seenItags = new Set<string>();
  // Muxed streams first when present (rare), then adaptive audio/silent video
  // served through the instance's latest_version proxy (CORS-open, tested).
  for (const streamRaw of asArray(data.formatStreams)) {
    const stream = asRecord(streamRaw);
    const itag = asString(stream.itag) || String(stream.itag ?? '');
    if (!itag || seenItags.has(itag)) continue;
    seenItags.add(itag);
    const height = asNumber(stream.height) || Number(/(\d{3,4})p/.exec(asString(stream.qualityLabel) || '')?.[1]) || null;
    qualities.push({
      label: `${height ? `${height}p` : 'جودة متاحة'} (MP4)`,
      format: 'mp4',
      url: `${instanceUri}/latest_version?id=${videoId}&itag=${encodeURIComponent(itag)}&local=true`,
      height, mode: 'video', size: asNumber(stream.size), hasAudio: true,
    });
  }
  const adaptive = asArray(data.adaptiveFormats).map((f) => asRecord(f));
  const audios = adaptive.filter((f) => (asString(f.type) || '').startsWith('audio'));
  const videos = adaptive.filter((f) => (asString(f.type) || '').startsWith('video'));
  const bestAudio = audios.sort((a, b) => (asNumber(b.bitrate) || 0) - (asNumber(a.bitrate) || 0))[0];
  if (bestAudio) {
    const itag = String(bestAudio.itag ?? '');
    if (itag && !seenItags.has(itag)) {
      seenItags.add(itag);
      qualities.push({
        label: 'تحميل الصوت (M4A)', format: 'm4a',
        url: `${instanceUri}/latest_version?id=${videoId}&itag=${encodeURIComponent(itag)}&local=true`,
        height: null, mode: 'audio', size: asNumber(bestAudio.size),
      });
    }
  }
  const bestVideo = videos
    .filter((f) => (asString(f.container) || 'mp4') === 'mp4')
    .sort((a, b) => (asNumber(b.height) || 0) - (asNumber(a.height) || 0))[0];
  if (bestVideo) {
    const itag = String(bestVideo.itag ?? '');
    const height = asNumber(bestVideo.height);
    if (itag && !seenItags.has(itag)) {
      seenItags.add(itag);
      qualities.push({
        label: `${height ? `${height}p` : 'جودة متاحة'} (MP4) — بدون صوت`, format: 'mp4',
        url: `${instanceUri}/latest_version?id=${videoId}&itag=${encodeURIComponent(itag)}&local=true`,
        height, mode: 'video', size: asNumber(bestVideo.size), hasAudio: false,
      });
    }
  }
  // Every delivered URL must stay on the discovered instance host.
  const safeQualities: ParsedQuality[] = [];
  for (const q of qualities) {
    const valid = await validatedCdnUrl(q.url, [instanceHost]);
    if (valid) safeQualities.push({ ...q, url: valid });
  }
  if (!safeQualities.length) return failOutcome(provider);
  const thumbs = asArray(data.videoThumbnails).map((t) => asRecord(t));
  const built = toExtractedMediaResult({
    title: asString(data.title),
    thumbnail: thumbs.length ? await validatedCdnUrl(thumbs[thumbs.length - 1].url, ['ytimg.com', 'ggpht.com', instanceHost]) : null,
    qualities: safeQualities,
  }, targetUrl, platform);
  const lengthSeconds = asNumber(data.lengthSeconds);
  if (lengthSeconds) built.duration = Math.round(lengthSeconds);
  const author = asString(data.author);
  if (author) built.uploader = author;
  return { id: provider.id, ok: true, blocked: false, result: built };
}


async function executeProviderAttempt(
  provider: ProviderEntry,
  targetUrl: string,
  platform: SupportedPlatform,
  parentSignal: AbortSignal,
  remainingGlobalMs: number
): Promise<ProviderAttemptOutcome> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const providerCap =
    provider.strategy === 'tikwm_api'
      ? TIKWM_TIMEOUT_MS
      : provider.strategy === 'loader_api'
      ? LOADER_POLL_TIMEOUT_MS
      : provider.strategy !== 'form_ajax' && provider.strategy !== 'html_form'
      ? JSON_API_TIMEOUT_MS
      : PER_ADAPTER_TIMEOUT_MS;
  const boundedTimeout = Math.max(800, Math.min(providerCap, remainingGlobalMs));
  const timer = setTimeout(() => controller.abort(), boundedTimeout);

  try {
    if (provider.strategy === 'tikwm_api') {
      return await runTikWmProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'cobalt_api') {
      return await runCobaltProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'loader_api') {
      return await runLoaderProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'fxtwitter_api') {
      return await runFxTwitterProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'pinterest_widget_api') {
      return await runPinterestWidgetProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'socialtap_api') {
      return await runSocialTapProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'cedds_fb_api') {
      return await runCeddsFbProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'fbdowns_api') {
      return await runFbDownsProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'drummerduck_ig_api') {
      return await runDrummerduckIgProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'oginstagram_api') {
      return await runOgInstagramProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'ig_embed_api') {
      return await runIgEmbedProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'nitter_api') {
      return await runNitterProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'pinclip_api') {
      return await runPinClipProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'pintodownload_api') {
      return await runPintoDownloadProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'invidious_api') {
      return await runInvidiousProvider(provider, targetUrl, platform, controller.signal);
    }
    return await runFormOrAjaxProvider(provider, targetUrl, platform, controller.signal);
  } catch (err) {
    return {
      id: provider.id,
      ok: false,
      blocked: false,
      reason: isAbortError(err, controller.signal) ? 'timeout' : 'otherFailed',
    };
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

type BatchCounts = Pick<
  ExtractionCounts,
  | 'attempted'
  | 'succeeded'
  | 'http403'
  | 'http429'
  | 'challenge'
  | 'parseFailed'
  | 'timeout'
  | 'otherFailed'
  | 'cancelled'
>;

async function raceProviderBatch(
  batch: ProviderEntry[],
  targetUrl: string,
  platform: SupportedPlatform,
  phase: ExtractionPhase,
  globalDeadlineAt: number
): Promise<{
  winner: OrchestratorSuccessPayload | null;
  failedIds: string[];
  blockedIds: string[];
  counts: BatchCounts;
  deadlineReached: boolean;
}> {
  const startedAt = Date.now();
  const remainingGlobalMs = globalDeadlineAt - startedAt;
  const batchController = new AbortController();
  const failedIds: string[] = [];
  const blockedIds: string[] = [];
  const counts: BatchCounts = {
    attempted: batch.length,
    succeeded: 0,
    http403: 0,
    http429: 0,
    challenge: 0,
    parseFailed: 0,
    timeout: 0,
    otherFailed: 0,
    cancelled: 0,
  };

  if (batch.length === 0 || remainingGlobalMs < 800) {
    if (remainingGlobalMs < 800 && batch.length > 0) {
      counts.timeout = batch.length;
    } else {
      counts.attempted = 0;
    }
    return {
      winner: null,
      failedIds,
      blockedIds,
      counts,
      deadlineReached: remainingGlobalMs < 800,
    };
  }

  return new Promise((resolve) => {
    let settled = false;
    let remaining = batch.length;
    let deadlineHit = false;

    const finish = (winner: OrchestratorSuccessPayload | null) => {
      if (settled) return;
      settled = true;
      batchController.abort();
      if (deadlineHit || winner) {
        const accounted =
          counts.succeeded +
          counts.http403 +
          counts.http429 +
          counts.challenge +
          counts.parseFailed +
          counts.timeout +
          counts.otherFailed +
          counts.cancelled;
        const unaccounted = Math.max(0, counts.attempted - accounted);
        if (deadlineHit) {
          counts.timeout += unaccounted;
        } else if (winner) {
          // Track sibling requests cancelled after the first real media hit
          counts.cancelled += unaccounted;
        }
      }
      resolve({
        winner,
        failedIds: deadlineHit ? [] : failedIds,
        blockedIds: deadlineHit ? [] : blockedIds,
        counts,
        deadlineReached: deadlineHit,
      });
    };

    const deadlineTimer = setTimeout(() => {
      if (!settled) {
        deadlineHit = true;
        finish(null);
      }
    }, Math.max(500, remainingGlobalMs - 200));

    for (const provider of batch) {
      executeProviderAttempt(
        provider,
        targetUrl,
        platform,
        batchController.signal,
        remainingGlobalMs
      )
        .then((outcome) => {
          if (settled || deadlineHit) return;
          if (outcome.ok && outcome.result && outcome.result.formats.length > 0) {
            clearTimeout(deadlineTimer);
            counts.succeeded += 1;
            const meta = {
              succeededId: outcome.id,
              failedIds,
              blockedIds,
              phase,
              latencyMs: Date.now() - startedAt,
            };
            finish({
              ...outcome.result,
              succeededId: outcome.id,
              failedIds,
              blockedIds,
              _meta: meta,
            });
            return;
          }
          if (outcome.blocked) {
            blockedIds.push(outcome.id);
            if (outcome.reason === 'http403') counts.http403 += 1;
            else if (outcome.reason === 'http429') counts.http429 += 1;
            else counts.challenge += 1;
          } else {
            failedIds.push(outcome.id);
            if (outcome.reason === 'timeout') counts.timeout += 1;
            else if (outcome.reason === 'parseFailed') counts.parseFailed += 1;
            else counts.otherFailed += 1;
          }
        })
        .catch(() => {
          if (!settled && !deadlineHit) {
            failedIds.push(provider.id);
            counts.otherFailed += 1;
          }
        })
        .finally(() => {
          remaining -= 1;
          if (remaining <= 0 && !settled) {
            clearTimeout(deadlineTimer);
            finish(null);
          }
        });
    }
  });
}

function orderWithPriority(
  entries: ProviderEntry[],
  priorityIds: string[]
): ProviderEntry[] {
  if (!priorityIds.length) return entries;
  const rank = new Map<string, number>();
  priorityIds.forEach((id, i) => rank.set(id, i));
  return [...entries].sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id)! : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b.id) ? rank.get(b.id)! : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return a.latencyMs - b.latencyMs;
  });
}

export async function probeSingleProvider(
  providerId: string,
  targetUrl: string,
  timeoutMs = 5500
): Promise<{
  id: string;
  ok: boolean;
  blocked: boolean;
  reason?: ProviderFailureReason;
  latencyMs: number;
  qualities: number;
  directHttps: boolean;
  mediaType: string;
}> {
  const provider = PROVIDER_REGISTRY.find((p) => p.id === providerId);
  if (!provider) {
    return {
      id: providerId,
      ok: false,
      blocked: false,
      reason: 'otherFailed',
      latencyMs: 0,
      qualities: 0,
      directHttps: false,
      mediaType: '-',
    };
  }
  const startedAt = Date.now();
  const platform = detectPlatformFromUrl(targetUrl);
  const parent = new AbortController();
  const outcome = await executeProviderAttempt(
    provider,
    targetUrl,
    platform,
    parent.signal,
    timeoutMs
  );
  const first = outcome.result?.formats?.[0];
  return {
    id: provider.id,
    ok: Boolean(outcome.ok && outcome.result && outcome.result.formats.length > 0),
    blocked: outcome.blocked,
    reason: outcome.reason,
    latencyMs: Date.now() - startedAt,
    qualities: outcome.result?.formats?.length || 0,
    directHttps: Boolean(first?.directUrl?.startsWith('https://')),
    mediaType: outcome.result?.mediaType || '-',
  };
}

export async function runOrchestratedExtraction(
  targetUrl: string,
  options: OrchestratorRequestOptions = {}
): Promise<
  | { ok: true; payload: OrchestratorSuccessPayload }
  | { ok: false; payload: OrchestratorFailurePayload }
> {
  const phase: ExtractionPhase = options.phase || 'primary';
  const excludeSet = new Set(options.skipIds || []);
  const platform = detectPlatformFromUrl(targetUrl);
  const batchSize = Math.max(
    1,
    Math.min(MAX_PARALLEL_BATCH_SIZE, options.batchSize || MAX_PARALLEL_BATCH_SIZE)
  );
  const batchOffset = Math.max(0, options.batchOffset || 0);
  const requestStart = options.requestStartedAt || Date.now();
  const globalDeadlineAt = requestStart + GLOBAL_DEADLINE_MS;

  if (Date.now() >= globalDeadlineAt - 800) {
    return {
      ok: false,
      payload: {
        error: UNIFIED_EXTRACTION_FAILURE_MESSAGE,
        succeededId: null,
        failedIds: [],
        blockedIds: [],
        nextOffset: batchOffset,
        hasMoreInPhase: false,
        phase,
        deadlineReached: true,
        diagnosticCode: 'deadline_reached',
        counts: emptyCounts(phase, 0, 0, Date.now() - requestStart, true),
      },
    };
  }

  // Phase 1: Native direct extractor (zero external provider dependency)
  if (phase === 'primary') {
    const startedAt = Date.now();
    const primaryBudget = Math.min(4000, globalDeadlineAt - startedAt);
    let primaryTimedOut = false;
    let primaryThrew = false;
    try {
      const nativeResult = await Promise.race([
        extractMediaMetadata(targetUrl),
        new Promise<null>((_, reject) =>
          setTimeout(() => {
            primaryTimedOut = true;
            reject(new Error('timeout'));
          }, primaryBudget)
        ),
      ]);
      if (nativeResult && nativeResult.formats && nativeResult.formats.length > 0) {
        const cleanNative = sanitizeMediaResultForClient(nativeResult);
        if (cleanNative.formats.length > 0) {
          const winCounts: ExtractionCounts = {
            ...emptyCounts('primary', 1, 0, Date.now() - startedAt, false),
            attempted: 1,
            succeeded: 1,
            notYetAttempted: 0,
          };
          return {
            ok: true,
            payload: {
              ...cleanNative,
              succeededId: 'native-direct',
            failedIds: [],
            blockedIds: [],
            counts: winCounts,
            _meta: {
              succeededId: 'native-direct',
              failedIds: [],
              blockedIds: [],
              phase: 'primary',
              latencyMs: Date.now() - startedAt,
              counts: winCounts,
            },
          },
        };
        }
      }
    } catch {
      if (!primaryTimedOut) primaryThrew = true;
    }

    const primaryCounts = emptyCounts('primary', 1, 0, Date.now() - startedAt, false);
    primaryCounts.attempted = 1;
    primaryCounts.notYetAttempted = 0;
    if (primaryTimedOut) primaryCounts.timeout = 1;
    else if (primaryThrew) primaryCounts.otherFailed = 1;
    else primaryCounts.parseFailed = 1;

    return {
      ok: false,
      payload: {
        error: UNIFIED_EXTRACTION_FAILURE_MESSAGE,
        succeededId: null,
        failedIds: [],
        blockedIds: [],
        nextOffset: 0,
        hasMoreInPhase: false,
        phase: 'primary',
        counts: primaryCounts,
      },
    };
  }

  // Phase 2: Platform-specific staggered racing (batches of up to 3 parallel providers)
  if (phase === 'platform') {
    const platformKey: Exclude<RegistryPlatform, 'fallback'> | null =
      platform === 'web' ? null : platform;
    const allPlatformProviders = (
      platformKey ? getProvidersForPlatform(platformKey, new Set()) : []
    ).filter(
      // Unconfigured Cobalt can only fail; don't waste a batch slot on it.
      (p) => p.strategy !== 'cobalt_api' || Boolean(process.env.COBALT_API_URL?.trim())
    );
    const total = allPlatformProviders.length;
    const skippedByClient = allPlatformProviders.filter((p) =>
      excludeSet.has(p.id)
    ).length;
    const candidates = platformKey
      ? orderWithPriority(
          allPlatformProviders.filter((p) => !excludeSet.has(p.id)),
          platform === 'tiktok'
            ? options.prioritizeProviderIds || []
            : [...PROVEN_PROVIDER_IDS, ...(options.prioritizeProviderIds || [])]
        )
      : [];

    // Fast solo path for TikTok: run tt-00 alone first so we don't waste failing sibling calls
    const effectiveBatchSize =
      platform === 'tiktok' &&
      batchOffset === 0 &&
      candidates[0]?.id === 'tt-00' &&
      !excludeSet.has('tt-00')
        ? 1
        : batchSize;

    const slice = candidates.slice(batchOffset, batchOffset + effectiveBatchSize);
    const raceResult = await raceProviderBatch(
      slice,
      targetUrl,
      platform,
      'platform',
      globalDeadlineAt
    );
    const notYetAttempted = Math.max(
      0,
      total - skippedByClient - raceResult.counts.attempted
    );
    const counts: ExtractionCounts = {
      total,
      skippedByClient,
      ...raceResult.counts,
      deadlineReached: false,
      elapsedMs: Date.now() - requestStart,
      phase: 'platform',
      notYetAttempted,
    };

    if (raceResult.winner) {
      const cleanWinner = sanitizeMediaResultForClient(raceResult.winner);
      if (cleanWinner.formats.length > 0) {
        return {
          ok: true,
          payload: {
            ...cleanWinner,
            counts,
            _meta: { ...cleanWinner._meta, counts },
          },
        };
      }
    }

    const nextOffset = batchOffset + slice.length;
    const deadlineReached =
      raceResult.deadlineReached || Date.now() >= globalDeadlineAt - 1000;
    const hasMoreInPhase = !deadlineReached && nextOffset < candidates.length;
    const allSkippedByClient = total > 0 && skippedByClient >= total;
    counts.deadlineReached = deadlineReached;

    const diagnosticCode: DiagnosticCode = deadlineReached
      ? 'deadline_reached'
      : allSkippedByClient
      ? 'all_providers_blocked'
      : !hasMoreInPhase &&
        raceResult.blockedIds.length > 0 &&
        raceResult.failedIds.length === 0
      ? 'all_providers_blocked'
      : 'no_media_links_parsed';

    return {
      ok: false,
      payload: {
        error: UNIFIED_EXTRACTION_FAILURE_MESSAGE,
        succeededId: null,
        failedIds: deadlineReached ? [] : raceResult.failedIds,
        blockedIds: deadlineReached ? [] : raceResult.blockedIds,
        nextOffset,
        hasMoreInPhase,
        phase: 'platform',
        deadlineReached,
        diagnosticCode,
        ...(allSkippedByClient ? { skippedReason: 'client_cooldown' as const } : {}),
        counts,
      },
    };
  }

  // Phase 3: Global fallback batch racing (only invoked after platform tier fails)
  const allFallbackProviders = getFallbackProviders(new Set()).filter(
    (p) => p.strategy !== 'cobalt_api' || Boolean(process.env.COBALT_API_URL?.trim())
  );
  const fbTotal = allFallbackProviders.length;
  const fbSkippedByClient = allFallbackProviders.filter((p) =>
    excludeSet.has(p.id)
  ).length;
  const fallbackCandidates = orderWithPriority(
    allFallbackProviders.filter((p) => !excludeSet.has(p.id)),
    options.prioritizeProviderIds || []
  );
  const fbSlice = fallbackCandidates.slice(batchOffset, batchOffset + batchSize);
  const fbRace = await raceProviderBatch(
    fbSlice,
    targetUrl,
    platform,
    'fallback',
    globalDeadlineAt
  );
  const fbNotYetAttempted = Math.max(
    0,
    fbTotal - fbSkippedByClient - fbRace.counts.attempted
  );
  const fbCounts: ExtractionCounts = {
    total: fbTotal,
    skippedByClient: fbSkippedByClient,
    ...fbRace.counts,
    deadlineReached: false,
    elapsedMs: Date.now() - requestStart,
    phase: 'fallback',
    notYetAttempted: fbNotYetAttempted,
  };

  if (fbRace.winner) {
    const cleanWinner = sanitizeMediaResultForClient(fbRace.winner);
    if (cleanWinner.formats.length > 0) {
      return {
        ok: true,
        payload: {
          ...cleanWinner,
          counts: fbCounts,
          _meta: { ...cleanWinner._meta, counts: fbCounts },
        },
      };
    }
  }

  const nextOffset = batchOffset + fbSlice.length;
  const deadlineReached =
    fbRace.deadlineReached || Date.now() >= globalDeadlineAt - 1000;
  const hasMoreInPhase = !deadlineReached && nextOffset < fallbackCandidates.length;
  const allSkippedByClient = fbTotal > 0 && fbSkippedByClient >= fbTotal;
  fbCounts.deadlineReached = deadlineReached;

  const diagnosticCode: DiagnosticCode = deadlineReached
    ? 'deadline_reached'
    : allSkippedByClient
    ? 'all_providers_blocked'
    : !hasMoreInPhase &&
      fbRace.blockedIds.length > 0 &&
      fbRace.failedIds.length === 0
    ? 'all_providers_blocked'
    : 'no_media_links_parsed';

  return {
    ok: false,
    payload: {
      error: UNIFIED_EXTRACTION_FAILURE_MESSAGE,
      succeededId: null,
      failedIds: deadlineReached ? [] : fbRace.failedIds,
      blockedIds: deadlineReached ? [] : fbRace.blockedIds,
      nextOffset,
      hasMoreInPhase,
      phase: 'fallback',
      deadlineReached,
      diagnosticCode,
      ...(allSkippedByClient ? { skippedReason: 'client_cooldown' as const } : {}),
      counts: fbCounts,
    },
  };
}

export function getRegistryStats() {
  return {
    totalUniqueProviders: PROVIDER_REGISTRY.length,
  };
}
