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
import { safeFetch, validatePublicHttpUrl } from './urlGuard.ts';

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
  _meta: {
    succeededId: string;
    failedIds: string[];
    blockedIds: string[];
    phase: ExtractionPhase;
    latencyMs: number;
  };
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
}

const PER_ADAPTER_TIMEOUT_MS = 5500;
const LOADER_POLL_TIMEOUT_MS = 4500;
const GLOBAL_DEADLINE_MS = 21000;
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
    if (h.includes('facebook.com') || h.includes('fb.watch') || h.includes('fb.com')) {
      return 'facebook';
    }
    if (h.includes('tiktok.com') || h.includes('vm.tiktok.com') || h.includes('vt.tiktok.com')) {
      return 'tiktok';
    }
    if (h.includes('twitter.com') || h.includes('x.com') || h.includes('t.co')) {
      return 'twitter';
    }
    if (h.includes('instagram.com') || h.includes('instagr.am')) {
      return 'instagram';
    }
    if (h.includes('youtube.com') || h.includes('youtu.be')) {
      return 'youtube';
    }
    if (h.includes('pinterest.') || h.includes('pin.it')) {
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

function isBlockedOrChallenge(status: number, body: string): boolean {
  if (status === 403 || status === 429 || status === 503) return true;
  if (!body) return false;
  const sample = body.slice(0, 14000).toLowerCase();
  return (
    sample.includes('just a moment...') ||
    sample.includes('cf-chl-') ||
    sample.includes('challenge-platform') ||
    sample.includes('turnstile') ||
    sample.includes('g-recaptcha') ||
    sample.includes('hcaptcha') ||
    sample.includes('attention required! | cloudflare') ||
    sample.includes('access denied') ||
    sample.includes('enable javascript and cookies to continue')
  );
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
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const h = parsed.hostname.toLowerCase();
    const providerHost = providerOriginHost.toLowerCase().replace(/^www\./, '');
    if (h === providerHost || h.endsWith(`.${providerHost}`)) return false;
    if (isAdOrForeignHost(h)) return false;

    const pathLower = parsed.pathname.toLowerCase();
    const queryLower = parsed.search.toLowerCase();
    if (/\.html?$|\.php$/i.test(pathLower) && !/video|download|media|mime=/.test(queryLower)) {
      return false;
    }

    const hasMediaExtension =
      /\.(mp4|webm|m4a|mp3|ogg|mov|jpg|jpeg|png|webp)(?:$|\?)/i.test(pathLower);
    const isKnownMediaCdn =
      /(?:^|\.)(?:fbcdn\.net|cdninstagram\.com|googlevideo\.com|video\.twimg\.com|pbs\.twimg\.com|tiktokcdn[^.]*\.com|tiktokv\.com|byteoversea\.com|v\.pinimg\.com|i\.pinimg\.com|snapcdn\.app|rapidcdn\.app|dl\.tiktokcdn\.com|tikcdn\.io|ssscdn\.io)$/i.test(
        h
      );
    const hasMediaQuery =
      /(?:[?&](?:mime=(?:video|audio)|content-type=(?:video|audio))|\/videoplayback(?:$|\?))/i.test(
        pathLower + queryLower
      );

    return hasMediaExtension || isKnownMediaCdn || hasMediaQuery;
  } catch {
    return false;
  }
}

interface ParsedQuality {
  label: string;
  format: string;
  url: string;
  height: number | null;
  mode: ExtractedMode;
  size: number | null;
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
      hasAudio: true,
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
        hasAudio: true,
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
  result?: ExtractedMediaResult;
}

async function runCobaltProvider(
  provider: ProviderEntry,
  targetUrl: string,
  platform: SupportedPlatform,
  signal: AbortSignal
): Promise<ProviderAttemptOutcome> {
  const endpoint = process.env.COBALT_API_URL?.trim() || 'https://api.cobalt.tools/';
  const validEndpoint = await validatePublicHttpUrl(endpoint);
  if (!validEndpoint) return { id: provider.id, ok: false, blocked: false };

  const { response, finalUrl } = await safeFetch(validEndpoint.toString(), {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      url: targetUrl,
      videoQuality: 'max',
      audioFormat: 'mp3',
    }),
    signal,
  });

  if (isAdOrForeignHost(new URL(finalUrl).hostname)) {
    return { id: provider.id, ok: false, blocked: true };
  }

  const rawText = await response.text().catch(() => '');
  if (isBlockedOrChallenge(response.status, rawText)) {
    return { id: provider.id, ok: false, blocked: true };
  }
  if (!response.ok) return { id: provider.id, ok: false, blocked: false };

  let data: {
    status?: string;
    url?: string;
    filename?: string;
    picker?: Array<{ type?: string; url?: string; thumb?: string }>;
  };
  try {
    data = JSON.parse(rawText);
  } catch {
    return { id: provider.id, ok: false, blocked: false };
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

  if (!qualities.length) return { id: provider.id, ok: false, blocked: false };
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

  const text = await response.text().catch(() => '');
  if (isBlockedOrChallenge(response.status, text)) {
    return { id: provider.id, ok: false, blocked: true };
  }
  if (!response.ok) return { id: provider.id, ok: false, blocked: false };

  const json = JSON.parse(text) as {
    success?: boolean;
    id?: string;
    title?: string;
    info?: { image?: string };
    download_url?: string;
  };
  if (!json.success) return { id: provider.id, ok: false, blocked: false };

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

  return { id: provider.id, ok: false, blocked: false };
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

  // Reject foreign/ad redirects (e.g., redirecting to google.com)
  if (isAdOrForeignHost(new URL(finalUrl).hostname)) {
    return { id: provider.id, ok: false, blocked: true };
  }

  const landingHtml = await landingRes.text().catch(() => '');
  if (isBlockedOrChallenge(landingRes.status, landingHtml)) {
    return { id: provider.id, ok: false, blocked: true };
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
    return { id: provider.id, ok: false, blocked: false };
  }

  const fieldName = provider.urlFields?.[0] || 'url';
  const csrfHeader = hiddenFields['csrf-token'] || hiddenFields['_token'];
  let sawBlocked = false;

  for (const actionUrl of actions) {
    if (signal.aborted) break;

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

    let body: string;
    if (isJsonApi) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({ ...hiddenFields, [fieldName]: targetUrl });
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      const params = new URLSearchParams(hiddenFields);
      params.set(fieldName, targetUrl);
      body = params.toString();
    }

    const { response: postRes, finalUrl: postFinalUrl } = await safeFetch(actionUrl, {
      method: 'POST',
      headers,
      body,
      signal,
    }).catch(() => ({
      response: null as unknown as Response,
      finalUrl: actionUrl,
    }));

    if (!postRes) continue;
    if (isAdOrForeignHost(new URL(postFinalUrl).hostname)) {
      sawBlocked = true;
      continue;
    }

    const rawBody = await postRes.text().catch(() => '');
    if (isBlockedOrChallenge(postRes.status, rawBody)) {
      sawBlocked = true;
      continue;
    }
    if (!postRes.ok) continue;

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

  return { id: provider.id, ok: false, blocked: sawBlocked };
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
    provider.strategy === 'loader_api'
      ? LOADER_POLL_TIMEOUT_MS
      : PER_ADAPTER_TIMEOUT_MS;
  const boundedTimeout = Math.max(800, Math.min(providerCap, remainingGlobalMs));
  const timer = setTimeout(() => controller.abort(), boundedTimeout);

  try {
    if (provider.strategy === 'cobalt_api') {
      return await runCobaltProvider(provider, targetUrl, platform, controller.signal);
    }
    if (provider.strategy === 'loader_api') {
      return await runLoaderProvider(provider, targetUrl, platform, controller.signal);
    }
    return await runFormOrAjaxProvider(provider, targetUrl, platform, controller.signal);
  } catch {
    return { id: provider.id, ok: false, blocked: false };
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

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
}> {
  const startedAt = Date.now();
  const remainingGlobalMs = globalDeadlineAt - startedAt;
  const batchController = new AbortController();
  const failedIds: string[] = [];
  const blockedIds: string[] = [];

  if (batch.length === 0 || remainingGlobalMs < 800) {
    return { winner: null, failedIds, blockedIds };
  }

  return new Promise((resolve) => {
    let settled = false;
    let remaining = batch.length;

    const finish = (winner: OrchestratorSuccessPayload | null) => {
      if (settled) return;
      settled = true;
      batchController.abort();
      resolve({ winner, failedIds, blockedIds });
    };

    for (const provider of batch) {
      executeProviderAttempt(
        provider,
        targetUrl,
        platform,
        batchController.signal,
        remainingGlobalMs
      )
        .then((outcome) => {
          if (settled) return;
          if (outcome.ok && outcome.result && outcome.result.formats.length > 0) {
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
          if (outcome.blocked) blockedIds.push(outcome.id);
          else failedIds.push(outcome.id);
        })
        .catch(() => {
          if (!settled) failedIds.push(provider.id);
        })
        .finally(() => {
          remaining -= 1;
          if (remaining <= 0 && !settled) {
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
      },
    };
  }

  // Phase 1: Native direct extractor (zero external provider dependency)
  if (phase === 'primary') {
    const startedAt = Date.now();
    const primaryBudget = Math.min(6500, globalDeadlineAt - startedAt);
    try {
      const nativeResult = await Promise.race([
        extractMediaMetadata(targetUrl),
        new Promise<null>((_, reject) =>
          setTimeout(() => reject(new Error('timeout')), primaryBudget)
        ),
      ]);
      if (nativeResult && nativeResult.formats && nativeResult.formats.length > 0) {
        return {
          ok: true,
          payload: {
            ...nativeResult,
            succeededId: 'native-direct',
            failedIds: [],
            blockedIds: [],
            _meta: {
              succeededId: 'native-direct',
              failedIds: [],
              blockedIds: [],
              phase: 'primary',
              latencyMs: Date.now() - startedAt,
            },
          },
        };
      }
    } catch {
      // proceed smoothly to platform batch racing
    }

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
      },
    };
  }

  // Phase 2: Platform-specific staggered racing (batches of up to 3 parallel providers)
  if (phase === 'platform') {
    const platformKey: Exclude<RegistryPlatform, 'fallback'> | null =
      platform === 'web' ? null : platform;
    const candidates = platformKey
      ? orderWithPriority(
          getProvidersForPlatform(platformKey, excludeSet),
          options.prioritizeProviderIds || []
        )
      : [];

    const slice = candidates.slice(batchOffset, batchOffset + batchSize);
    const raceResult = await raceProviderBatch(
      slice,
      targetUrl,
      platform,
      'platform',
      globalDeadlineAt
    );
    if (raceResult.winner) {
      return { ok: true, payload: raceResult.winner };
    }

    const nextOffset = batchOffset + slice.length;
    const deadlineReached = Date.now() >= globalDeadlineAt - 1000;
    return {
      ok: false,
      payload: {
        error: UNIFIED_EXTRACTION_FAILURE_MESSAGE,
        succeededId: null,
        failedIds: raceResult.failedIds,
        blockedIds: raceResult.blockedIds,
        nextOffset,
        hasMoreInPhase: !deadlineReached && nextOffset < candidates.length,
        phase: 'platform',
        deadlineReached,
      },
    };
  }

  // Phase 3: Global fallback batch racing (only invoked after platform tier fails)
  const fallbackCandidates = orderWithPriority(
    getFallbackProviders(excludeSet),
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
  if (fbRace.winner) {
    return { ok: true, payload: fbRace.winner };
  }

  const nextOffset = batchOffset + fbSlice.length;
  const deadlineReached = Date.now() >= globalDeadlineAt - 1000;
  return {
    ok: false,
    payload: {
      error: UNIFIED_EXTRACTION_FAILURE_MESSAGE,
      succeededId: null,
      failedIds: fbRace.failedIds,
      blockedIds: fbRace.blockedIds,
      nextOffset,
      hasMoreInPhase: !deadlineReached && nextOffset < fallbackCandidates.length,
      phase: 'fallback',
      deadlineReached,
    },
  };
}

export function getRegistryStats() {
  return {
    totalUniqueProviders: PROVIDER_REGISTRY.length,
  };
}
