import * as cheerio from 'cheerio';
import {
  isExactHostOrSubdomain,
  readResponseTextLimited,
  safeFetch,
} from './urlGuard.ts';

export type ExtractedMode = 'video' | 'audio' | 'image';
export type ClientUaHint = 'ios' | 'android' | 'tiktok' | 'default';

export interface ExtractedFormat {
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
  mode: ExtractedMode;
}

export interface ExtractedMediaResult {
  id: string;
  title: string;
  thumbnail: string | null;
  duration: number;
  uploader: string;
  webpage_url: string;
  extractor: string;
  mediaType: ExtractedMode;
  formats: ExtractedFormat[];
  embedUrl?: string | null;
  metadataOnly?: boolean;
  notice?: string | null;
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

export const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
export const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const YOUTUBE_IOS_UA =
  'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)';
export const YOUTUBE_ANDROID_UA =
  'com.google.android.youtube/20.10.38 (Linux; U; Android 15) gzip';

export const META_LOGIN_WALL_ERROR =
  'إنستجرام أو فيسبوك طلب تسجيل الدخول من السيرفر السحابي لهذا الرابط. تأكد أن المقطع عام أو أعد المحاولة لاحقاً.';

function buildNavigateHeaders(ua = MOBILE_UA): Record<string, string> {
  return {
    'User-Agent': ua,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ar,en-US;q=0.9',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Dest': 'document',
  };
}

function detectPlatform(hostname: string): string {
  const h = hostname.toLowerCase();
  if (isExactHostOrSubdomain(h, 'youtube.com') || isExactHostOrSubdomain(h, 'youtu.be'))
    return 'youtube';
  if (isExactHostOrSubdomain(h, 'tiktok.com')) return 'tiktok';
  if (isExactHostOrSubdomain(h, 'instagram.com') || isExactHostOrSubdomain(h, 'instagr.am'))
    return 'instagram';
  if (
    isExactHostOrSubdomain(h, 'facebook.com') ||
    isExactHostOrSubdomain(h, 'fb.watch') ||
    isExactHostOrSubdomain(h, 'fb.com')
  )
    return 'facebook';
  if (isExactHostOrSubdomain(h, 'twitter.com') || isExactHostOrSubdomain(h, 'x.com'))
    return 'twitter';
  return 'web';
}

function qualityTagForHeight(height: number | null): string {
  if (!height) return 'جودة أصلية';
  if (height >= 2160) return `${height}p 4K`;
  if (height >= 1440) return `${height}p QHD`;
  if (height >= 1080) return `${height}p FHD`;
  if (height >= 720) return `${height}p HD`;
  return `${height}p`;
}

async function probeContentLength(
  url: string,
  timeoutMs = 1100,
  extraHeaders: Record<string, string> = {}
): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const { response } = await safeFetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': MOBILE_UA, ...extraHeaders },
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) return null;
    const len = Number(response.headers.get('content-length'));
    return Number.isFinite(len) && len > 0 ? len : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 1. YouTube Innertube Extractor (TVHTML5_SIMPLY_EMBEDDED_PLAYER + IOS + ANDROID)
// ---------------------------------------------------------------------------
export function parseYouTubeVideoId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();

    if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
      const id = u.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }

    if (isExactHostOrSubdomain(host, 'youtube.com')) {
      const vParam = u.searchParams.get('v');
      if (vParam && /^[a-zA-Z0-9_-]{11}$/.test(vParam)) {
        return vParam;
      }
      const parts = u.pathname.split('/').filter(Boolean);
      if (
        parts.length >= 2 &&
        ['shorts', 'live', 'embed', 'v'].includes(parts[0])
      ) {
        return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
      }
    }
  } catch {
    // regex fallback
  }

  const regex =
    /(?:v=|youtu\.be\/|youtube\.com\/(?:shorts|live|embed)\/)([a-zA-Z0-9_-]{11})/;
  const match = regex.exec(rawUrl);
  return match ? match[1] : null;
}

interface InnertubeFormatRaw {
  itag?: number;
  url?: string;
  mimeType?: string;
  bitrate?: number;
  width?: number;
  height?: number;
  fps?: number;
  qualityLabel?: string;
  contentLength?: string;
}

interface InnertubePlayerResponse {
  playabilityStatus?: {
    status?: string;
    reason?: string;
  };
  videoDetails?: {
    videoId?: string;
    title?: string;
    lengthSeconds?: string;
    author?: string;
    thumbnail?: {
      thumbnails?: Array<{ url?: string; width?: number; height?: number }>;
    };
  };
  streamingData?: {
    formats?: InnertubeFormatRaw[];
    adaptiveFormats?: InnertubeFormatRaw[];
  };
}

async function fetchYouTubeClientTokens(
  videoId: string
): Promise<{ apiKey: string | null; visitorData: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`https://www.youtube.com/embed/${videoId}`, {
      headers: buildNavigateHeaders(MOBILE_UA),
      signal: controller.signal,
    });
    if (!res.ok) return { apiKey: null, visitorData: null };
    const html = await res.text();
    const apiKey = (/"INNERTUBE_API_KEY":"([^"]+)"/.exec(html) || [])[1] || null;
    const visitorData =
      (/"VISITOR_DATA":"([^"]+)"/.exec(html) || [])[1] || null;
    return { apiKey, visitorData };
  } catch {
    return { apiKey: null, visitorData: null };
  } finally {
    clearTimeout(timer);
  }
}

async function callInnertubePlayer(
  videoId: string,
  clientType: 'TV_EMBED' | 'IOS' | 'ANDROID',
  tokens: { apiKey: string | null; visitorData: string | null },
  versionOverride?: string
): Promise<InnertubePlayerResponse> {
  const clientVersion =
    versionOverride ||
    (clientType === 'TV_EMBED'
      ? '2.0'
      : clientType === 'IOS'
      ? '20.10.4'
      : '20.10.38');

  const body =
    clientType === 'TV_EMBED'
      ? {
          videoId,
          context: {
            client: {
              clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
              clientVersion,
              hl: 'ar',
              gl: 'EG',
              ...(tokens.visitorData ? { visitorData: tokens.visitorData } : {}),
            },
            thirdParty: { embedUrl: 'https://www.youtube.com/' },
          },
          contentCheckOk: true,
          racyCheckOk: true,
        }
      : clientType === 'IOS'
      ? {
          videoId,
          context: {
            client: {
              clientName: 'IOS',
              clientVersion,
              deviceMake: 'Apple',
              deviceModel: 'iPhone16,2',
              osName: 'iPhone',
              osVersion: '18.3.2.22D82',
              hl: 'ar',
              gl: 'EG',
              ...(tokens.visitorData ? { visitorData: tokens.visitorData } : {}),
            },
          },
          contentCheckOk: true,
          racyCheckOk: true,
        }
      : {
          videoId,
          context: {
            client: {
              clientName: 'ANDROID',
              clientVersion,
              androidSdkVersion: 35,
              hl: 'ar',
              gl: 'EG',
              ...(tokens.visitorData ? { visitorData: tokens.visitorData } : {}),
            },
          },
          contentCheckOk: true,
          racyCheckOk: true,
        };

  const endpoint = tokens.apiKey
    ? `https://www.youtube.com/youtubei/v1/player?prettyPrint=false&key=${encodeURIComponent(
        tokens.apiKey
      )}`
    : 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

  const ua =
    clientType === 'IOS'
      ? YOUTUBE_IOS_UA
      : clientType === 'ANDROID'
      ? YOUTUBE_ANDROID_UA
      : MOBILE_UA;

  const clientIdHeader =
    clientType === 'TV_EMBED' ? '85' : clientType === 'IOS' ? '5' : '3';

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': ua,
    'X-YouTube-Client-Name': clientIdHeader,
    'X-YouTube-Client-Version': clientVersion,
    Origin: 'https://www.youtube.com',
  };
  if (tokens.visitorData) {
    headers['X-Goog-Visitor-Id'] = tokens.visitorData;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return (await res.json()) as InnertubePlayerResponse;
  } finally {
    clearTimeout(timer);
  }
}

function parseMimeDetails(mimeType = ''): {
  container: string;
  codecs: string | null;
  isVideo: boolean;
  isAudio: boolean;
} {
  const [base, rest] = mimeType.split(';');
  const [kind, subtype] = (base || '').trim().toLowerCase().split('/');
  const codecsMatch = /codecs="([^"]+)"/i.exec(rest || '');
  return {
    container: subtype || 'mp4',
    codecs: codecsMatch ? codecsMatch[1] : null,
    isVideo: kind === 'video',
    isAudio: kind === 'audio',
  };
}

async function extractYouTube(rawUrl: string): Promise<ExtractedMediaResult> {
  const videoId = parseYouTubeVideoId(rawUrl);
  if (!videoId) {
    throw new Error('لم يتم التعرف على معرّف فيديو يوتيوب في الرابط.');
  }

  const tokens = await fetchYouTubeClientTokens(videoId);
  const hasPlayableStreams = (resp: InnertubePlayerResponse | null) =>
    Boolean(
      resp?.playabilityStatus?.status === 'OK' &&
        (resp.streamingData?.formats?.length || 0) +
          (resp.streamingData?.adaptiveFormats?.length || 0) >
          0
    );

  const attempts: Array<{
    type: 'TV_EMBED' | 'IOS' | 'ANDROID';
    ver: string;
    hint: ClientUaHint;
  }> = [
    { type: 'IOS', ver: '20.10.4', hint: 'ios' },
    { type: 'TV_EMBED', ver: '2.0', hint: 'default' },
    { type: 'ANDROID', ver: '20.10.38', hint: 'android' },
  ];

  let chosenData: InnertubePlayerResponse | null = null;
  let lastMeaningfulResp: InnertubePlayerResponse | null = null;
  let clientUsed: ClientUaHint = 'ios';

  for (const att of attempts) {
    const resp = await callInnertubePlayer(
      videoId,
      att.type,
      tokens,
      att.ver
    ).catch(() => null);
    if (resp) lastMeaningfulResp = resp;
    if (hasPlayableStreams(resp)) {
      chosenData = resp;
      clientUsed = att.hint;
      break;
    }
  }

  if (!chosenData) {
    const reason = lastMeaningfulResp?.playabilityStatus?.reason;
    throw new Error(
      reason
        ? `المنصة رفضت الوصول للرابط: ${reason}`
        : 'تعذر سحب مسارات البث من يوتيوب حالياً. قد يكون الفيديو خاصاً أو محمياً.'
    );
  }

  const combinedFormats = (chosenData.streamingData?.formats || []).filter(
    (f) => Boolean(f.url)
  );
  const adaptiveFormats = (
    chosenData.streamingData?.adaptiveFormats || []
  ).filter((f) => Boolean(f.url));

  const videoMap = new Map<string, ExtractedFormat>();

  for (const f of combinedFormats) {
    if (!f.url) continue;
    const height = f.height || parseInt(f.qualityLabel || '', 10) || 0;
    if (!height) continue;
    const mime = parseMimeDetails(f.mimeType);
    const size = f.contentLength ? Number(f.contentLength) : null;
    const tbr = f.bitrate ? Math.round(f.bitrate / 1000) : null;
    const key = `${height}-muxed`;
    const existing = videoMap.get(key);

    if (!existing || (tbr || 0) > (existing.tbr || 0)) {
      videoMap.set(key, {
        id: `yt-muxed-${f.itag || height}`,
        label: f.qualityLabel || qualityTagForHeight(height),
        height,
        width: f.width || null,
        fps: f.fps || null,
        ext: mime.container === 'webm' ? 'webm' : 'mp4',
        vcodec: mime.codecs,
        acodec: 'aac',
        tbr,
        filesize: size,
        hasVideo: true,
        hasAudio: true,
        isOriginalBest: false,
        directUrl: f.url,
        clientHint: clientUsed,
        mode: 'video',
      });
    }
  }

  for (const f of adaptiveFormats) {
    if (!f.url) continue;
    const mime = parseMimeDetails(f.mimeType);
    if (!mime.isVideo) continue;
    const height = f.height || parseInt(f.qualityLabel || '', 10) || 0;
    if (!height) continue;

    const isMp4 = mime.container === 'mp4';
    const key = `${height}-adaptive`;
    const size = f.contentLength ? Number(f.contentLength) : null;
    const tbr = f.bitrate ? Math.round(f.bitrate / 1000) : null;
    if (videoMap.has(`${height}-muxed`) && height <= 720) continue;

    const existing = videoMap.get(key);
    const score = (isMp4 ? 1000000 : 0) + (f.fps || 0) * 1000 + (tbr || 0);
    const prevScore = existing
      ? (existing.ext === 'mp4' ? 1000000 : 0) +
        (existing.fps || 0) * 1000 +
        (existing.tbr || 0)
      : -1;

    if (!existing || score > prevScore) {
      videoMap.set(key, {
        id: `yt-adaptive-${f.itag || height}`,
        label: `${f.qualityLabel || qualityTagForHeight(height)} (فيديو عالي الدقة)`,
        height,
        width: f.width || null,
        fps: f.fps || null,
        ext: isMp4 ? 'mp4' : mime.container,
        vcodec: mime.codecs,
        acodec: null,
        tbr,
        filesize: size,
        hasVideo: true,
        hasAudio: false,
        isOriginalBest: false,
        directUrl: f.url,
        clientHint: clientUsed,
        mode: 'video',
      });
    }
  }

  const sortedVideos = Array.from(videoMap.values()).sort((a, b) => {
    if (a.hasAudio !== b.hasAudio) return a.hasAudio ? -1 : 1;
    return (b.height || 0) - (a.height || 0);
  });

  const audioStreams = adaptiveFormats
    .filter((f) => Boolean(f.url) && parseMimeDetails(f.mimeType).isAudio)
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

  const formats: ExtractedFormat[] = [];
  if (sortedVideos.length > 0) {
    const top = sortedVideos[0];
    formats.push({
      ...top,
      id: 'original-best',
      label: `الجودة الأصلية الأعلى (${top.label})`,
      isOriginalBest: true,
    });

    const displayVideos = [...sortedVideos].sort(
      (a, b) => (b.height || 0) - (a.height || 0)
    );
    for (const v of displayVideos) {
      formats.push(v);
    }
  }

  const bestM4a = audioStreams.find(
    (a) => parseMimeDetails(a.mimeType).container === 'mp4'
  );
  const bestAudio = bestM4a || audioStreams[0];

  if (bestAudio && bestAudio.url) {
    const audioKbps = bestAudio.bitrate
      ? Math.round(bestAudio.bitrate / 1000)
      : 128;
    const audioMime = parseMimeDetails(bestAudio.mimeType);
    formats.push({
      id: `yt-audio-${bestAudio.itag || 'best'}`,
      label: `تحميل كملف صوتي MP3 / M4A (${audioKbps}kbps)`,
      height: null,
      width: null,
      fps: null,
      ext: 'mp3',
      vcodec: null,
      acodec: audioMime.codecs || audioMime.container,
      tbr: audioKbps,
      filesize: bestAudio.contentLength
        ? Number(bestAudio.contentLength)
        : null,
      hasVideo: false,
      hasAudio: true,
      isOriginalBest: false,
      directUrl: bestAudio.url,
      bitrate: audioKbps,
      clientHint: clientUsed,
      mode: 'audio',
    });
  }

  if (!formats.length) {
    throw new Error('لم يتم العثور على جودات قابلة للتحميل لهذا الفيديو.');
  }

  const thumbs = chosenData.videoDetails?.thumbnail?.thumbnails || [];
  const bestThumb = thumbs.length ? thumbs[thumbs.length - 1].url || null : null;

  return {
    id: chosenData.videoDetails?.videoId || videoId,
    title: chosenData.videoDetails?.title || `فيديو يوتيوب (${videoId})`,
    thumbnail: bestThumb,
    duration: Number(chosenData.videoDetails?.lengthSeconds) || 0,
    uploader: chosenData.videoDetails?.author || 'YouTube',
    webpage_url: `https://www.youtube.com/watch?v=${videoId}`,
    extractor: 'YouTube',
    mediaType: 'video',
    formats,
  };
}

// ---------------------------------------------------------------------------
// 2. Instagram Embed Captioned Extractor
// ---------------------------------------------------------------------------
function extractInstagramShortcode(rawUrl: string): {
  shortcode: string;
  kind: string;
} | null {
  const m = /instagram\.com\/(?:[^/]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i.exec(
    rawUrl
  );
  if (!m) return null;
  const kind = m[1].toLowerCase() === 'reels' ? 'reel' : m[1].toLowerCase();
  return { shortcode: m[2], kind };
}

function unescapeEmbeddedUrl(raw: string): string {
  try {
    return JSON.parse(`"${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
      .replace(/\\u002F/gi, '/')
      .replace(/\\u0026/gi, '&')
      .replace(/\\\//g, '/')
      .replace(/&amp;/g, '&');
  } catch {
    return raw
      .replace(/\\u002F/gi, '/')
      .replace(/\\u0026/gi, '&')
      .replace(/\\u0025/gi, '%')
      .replace(/\\u003D/gi, '=')
      .replace(/\\u003F/gi, '?')
      .replace(/\\\//g, '/')
      .replace(/&amp;/g, '&');
  }
}

function unescapeJsonStringLiteral(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return unescapeEmbeddedUrl(raw);
  }
}

async function extractInstagram(rawUrl: string): Promise<ExtractedMediaResult> {
  const parsed = extractInstagramShortcode(rawUrl);
  if (!parsed) {
    throw new Error(META_LOGIN_WALL_ERROR);
  }

  const embedUrls = Array.from(
    new Set([
      `https://www.instagram.com/reel/${parsed.shortcode}/embed/captioned/`,
      `https://www.instagram.com/p/${parsed.shortcode}/embed/captioned/`,
      `https://www.instagram.com/${parsed.kind}/${parsed.shortcode}/embed/captioned/`,
    ])
  );

  for (const embedUrl of embedUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const { response, finalUrl } = await safeFetch(embedUrl, {
        headers: buildNavigateHeaders(MOBILE_UA),
        signal: controller.signal,
      });
      if (!response.ok) continue;
      if (finalUrl.includes('/accounts/login')) continue;

      const html = await response.text();
      if (
        html.includes('accounts/login') &&
        !html.includes('video_url') &&
        !html.includes('<video') &&
        !html.includes('EmbeddedMediaImage')
      ) {
        continue;
      }

      const $ = cheerio.load(html);

      const videoMatches = [
        ...html.matchAll(/"video_url"\s*:\s*"([^"]+)"/g),
        ...html.matchAll(/"contentUrl"\s*:\s*"([^"]+)"/g),
      ];
      const videoTagSrc =
        $('video source').first().attr('src') || $('video').first().attr('src');

      const rawVideoUrl =
        (videoMatches[0] ? unescapeJsonStringLiteral(videoMatches[0][1]) : null) ||
        videoTagSrc ||
        null;

      const thumbMatch = /"display_url"\s*:\s*"([^"]+)"/.exec(html);
      const rawThumb =
        (thumbMatch ? unescapeJsonStringLiteral(thumbMatch[1]) : null) ||
        $('img.EmbeddedMediaImage').attr('src') ||
        $('meta[property="og:image"]').attr('content') ||
        null;

      const captionText =
        $('.Caption').text().trim() ||
        $('meta[property="og:title"]').attr('content') ||
        `منشور إنستجرام (${parsed.shortcode})`;

      if (rawVideoUrl && rawVideoUrl.startsWith('http')) {
        const size = await probeContentLength(rawVideoUrl, 1000);
        return {
          id: parsed.shortcode,
          title: captionText.slice(0, 140),
          thumbnail: rawThumb,
          duration: 0,
          uploader: 'Instagram',
          webpage_url: rawUrl,
          extractor: 'Instagram',
          mediaType: 'video',
          formats: [
            {
              id: 'original-best',
              label: 'الجودة الأصلية الأعلى (MP4)',
              height: null,
              width: null,
              fps: null,
              ext: 'mp4',
              vcodec: 'h264',
              acodec: 'aac',
              tbr: null,
              filesize: size,
              hasVideo: true,
              hasAudio: true,
              isOriginalBest: true,
              directUrl: rawVideoUrl,
              clientHint: 'default',
              mode: 'video',
            },
            {
              id: 'ig-audio-mp3',
              label: 'تحميل كملف صوتي MP3 / M4A',
              height: null,
              width: null,
              fps: null,
              ext: 'mp3',
              vcodec: null,
              acodec: 'mp3',
              tbr: 192,
              filesize: null,
              hasVideo: false,
              hasAudio: true,
              isOriginalBest: false,
              directUrl: rawVideoUrl,
              bitrate: 192,
              clientHint: 'default',
              mode: 'audio',
            },
          ],
        };
      }

      if (rawThumb && rawThumb.startsWith('http')) {
        const imgSize = await probeContentLength(rawThumb, 1000);
        return {
          id: parsed.shortcode,
          title: captionText.slice(0, 140),
          thumbnail: rawThumb,
          duration: 0,
          uploader: 'Instagram',
          webpage_url: rawUrl,
          extractor: 'Instagram',
          mediaType: 'image',
          formats: [
            {
              id: 'original-best',
              label: 'الجودة الأصلية الأعلى (صورة)',
              height: null,
              width: null,
              fps: null,
              ext: 'jpg',
              vcodec: null,
              acodec: null,
              tbr: null,
              filesize: imgSize,
              hasVideo: false,
              hasAudio: false,
              isOriginalBest: true,
              directUrl: rawThumb,
              clientHint: 'default',
              mode: 'image',
            },
          ],
        };
      }
    } catch {
      // try next embed url
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(META_LOGIN_WALL_ERROR);
}

// ---------------------------------------------------------------------------
// 3. Facebook Dedicated Extractor (Redirect Resolve + Desktop HTML JSON)
// ---------------------------------------------------------------------------
async function extractFacebook(rawUrl: string): Promise<ExtractedMediaResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 11000);

  let response: Response;
  let finalUrl: string;
  try {
    const res = await safeFetch(
      rawUrl,
      {
        method: 'GET',
        headers: buildNavigateHeaders(DESKTOP_UA),
        signal: controller.signal,
      },
      6
    );
    response = res.response;
    finalUrl = res.finalUrl;
  } finally {
    clearTimeout(timer);
  }

  if (finalUrl.includes('/login') || finalUrl.includes('checkpoint')) {
    await response.body?.cancel().catch(() => {});
    throw new Error(META_LOGIN_WALL_ERROR);
  }

  if (!response.ok) {
    throw new Error(META_LOGIN_WALL_ERROR);
  }

  let html = await response.text();
  let $ = cheerio.load(html);

  // Normalize m.facebook / mbasic.facebook -> www.facebook desktop if video JSON missing
  const hasVideoFields = (body: string) =>
    /(browser_native_hd_url|playable_url_quality_hd|browser_native_sd_url|playable_url|hd_src|sd_src)/.test(
      body
    );

  if (!hasVideoFields(html)) {
    try {
      const canonical = new URL(finalUrl);
      if (
        canonical.hostname === 'm.facebook.com' ||
        canonical.hostname === 'mbasic.facebook.com'
      ) {
        canonical.hostname = 'www.facebook.com';
        const deskCtrl = new AbortController();
        const deskTimer = setTimeout(() => deskCtrl.abort(), 7000);
        try {
          const deskRes = await safeFetch(canonical.toString(), {
            method: 'GET',
            headers: buildNavigateHeaders(DESKTOP_UA),
            signal: deskCtrl.signal,
          });
          if (deskRes.response.ok && !deskRes.finalUrl.includes('/login')) {
            html = await deskRes.response.text();
            finalUrl = deskRes.finalUrl;
            $ = cheerio.load(html);
          }
        } finally {
          clearTimeout(deskTimer);
        }
      }
    } catch {
      // keep existing html
    }
  }

  const videoCandidates: Array<{
    url: string;
    label: string;
    height: number | null;
    size: number | null;
  }> = [];

  const hdFields = [
    ...html.matchAll(
      /"(?:browser_native_hd_url|playable_url_quality_hd|hd_src)"\s*:\s*"([^"]+)"/g
    ),
  ];
  for (const m of hdFields) {
    const u = unescapeJsonStringLiteral(m[1]);
    if (u.startsWith('http')) {
      videoCandidates.push({
        url: u,
        label: '1080p / HD جودة عالية',
        height: 1080,
        size: null,
      });
    }
  }

  const sdFields = [
    ...html.matchAll(
      /"(?:browser_native_sd_url|playable_url|sd_src)"\s*:\s*"([^"]+)"/g
    ),
  ];
  for (const m of sdFields) {
    const u = unescapeJsonStringLiteral(m[1]);
    if (u.startsWith('http')) {
      videoCandidates.push({
        url: u,
        label: '480p / SD جودة قياسية',
        height: 480,
        size: null,
      });
    }
  }

  const ogVideo =
    $('meta[property="og:video:secure_url"]').attr('content') ||
    $('meta[property="og:video"]').attr('content') ||
    $('video source').first().attr('src') ||
    $('video').first().attr('src');
  if (ogVideo && ogVideo.startsWith('http')) {
    videoCandidates.push({
      url: ogVideo,
      label: 'جودة فيسبوك المتاحة (MP4)',
      height: 720,
      size: null,
    });
  }

  const seen = new Set<string>();
  const uniqueVideos = videoCandidates.filter((v) => {
    if (!v.url || seen.has(v.url)) return false;
    seen.add(v.url);
    return true;
  });

  if (uniqueVideos.length === 0) {
    throw new Error(META_LOGIN_WALL_ERROR);
  }

  await Promise.all(
    uniqueVideos.slice(0, 4).map(async (v) => {
      v.size = await probeContentLength(v.url, 1000);
    })
  );

  uniqueVideos.sort((a, b) => (b.height || 0) - (a.height || 0));
  const top = uniqueVideos[0];

  const formats: ExtractedFormat[] = [
    {
      id: 'original-best',
      label: `الجودة الأصلية الأعلى (${top.label})`,
      height: top.height,
      width: null,
      fps: null,
      ext: 'mp4',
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
    },
    ...uniqueVideos.map((v, idx) => ({
      id: `fb-mp4-${idx}`,
      label: v.label,
      height: v.height,
      width: null,
      fps: null,
      ext: 'mp4',
      vcodec: 'h264',
      acodec: 'aac',
      tbr: null,
      filesize: v.size,
      hasVideo: true,
      hasAudio: true,
      isOriginalBest: false,
      directUrl: v.url,
      clientHint: 'default' as ClientUaHint,
      mode: 'video' as ExtractedMode,
    })),
    {
      id: 'fb-audio-mp3',
      label: 'تحميل كملف صوتي MP3 / M4A',
      height: null,
      width: null,
      fps: null,
      ext: 'mp3',
      vcodec: null,
      acodec: 'mp3',
      tbr: 192,
      filesize: null,
      hasVideo: false,
      hasAudio: true,
      isOriginalBest: false,
      directUrl: top.url,
      bitrate: 192,
      clientHint: 'default',
      mode: 'audio',
    },
  ];

  const title =
    $('meta[property="og:title"]').attr('content') ||
    $('title').text().trim() ||
    'فيديو فيسبوك';
  const thumbnail =
    $('meta[property="og:image"]').attr('content') ||
    $('meta[name="twitter:image"]').attr('content') ||
    null;

  return {
    id: String(Date.now()),
    title: title.trim(),
    thumbnail,
    duration: 0,
    uploader: 'Facebook',
    webpage_url: finalUrl,
    extractor: 'Facebook',
    mediaType: 'video',
    formats,
  };
}

// ---------------------------------------------------------------------------
// 4. TikTok Dedicated Extractor (Redirect + Set-Cookie Capture + Rehydration)
// ---------------------------------------------------------------------------
async function extractTikTok(rawUrl: string): Promise<ExtractedMediaResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 11000);

  let response: Response;
  let finalUrl: string;
  let cookies: string;
  try {
    const res = await safeFetch(
      rawUrl,
      {
        method: 'GET',
        headers: buildNavigateHeaders(MOBILE_UA),
        signal: controller.signal,
      },
      6,
      { forwardCookiesOnRedirect: true }
    );
    response = res.response;
    finalUrl = res.finalUrl;
    cookies = res.cookies;
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(
      `رفض تيك توك الوصول للرابط (HTTP ${response.status}). تأكد أن المقطع عام.`
    );
  }

  const html = await response.text();
  const $ = cheerio.load(html);
  const cookieToken = cookies
    ? Buffer.from(cookies, 'utf8').toString('base64url')
    : undefined;
  const probeHeaders: Record<string, string> = {
    'User-Agent': MOBILE_UA,
    Referer: 'https://www.tiktok.com/',
    ...(cookies ? { Cookie: cookies } : {}),
  };

  let itemStruct: {
    id?: string;
    desc?: string;
    author?: { nickname?: string; uniqueId?: string };
    video?: {
      duration?: number;
      height?: number;
      width?: number;
      cover?: string;
      originCover?: string;
      dynamicCover?: string;
      playAddr?: string;
      downloadAddr?: string;
      bitrateInfo?: Array<{
        GearName?: string;
        Bitrate?: number;
        PlayAddr?: {
          UrlList?: string[];
          Height?: number;
          Width?: number;
          DataSize?: number | string;
        };
      }>;
    };
    music?: {
      playUrl?: string;
      title?: string;
    };
  } | null = null;

  const univScript = $('#__UNIVERSAL_DATA_FOR_REHYDRATION__').html();
  if (univScript) {
    try {
      const json = JSON.parse(univScript);
      itemStruct =
        json?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct ||
        null;
    } catch {
      itemStruct = null;
    }
  }

  // Fallback to SIGI_STATE if __UNIVERSAL_DATA_FOR_REHYDRATION__ absent
  if (!itemStruct) {
    const sigiScript = $('#SIGI_STATE').html();
    if (sigiScript) {
      try {
        const sigi = JSON.parse(sigiScript) as {
          ItemModule?: Record<string, unknown>;
        };
        const firstKey = sigi.ItemModule ? Object.keys(sigi.ItemModule)[0] : '';
        if (firstKey && sigi.ItemModule) {
          itemStruct = sigi.ItemModule[firstKey] as typeof itemStruct;
        }
      } catch {
        itemStruct = null;
      }
    }
  }

  if (!itemStruct?.video) {
    throw new Error(
      'تعذر استخراج بيانات الفيديو من تيك توك. قد يكون المقطع خاصاً أو يتطلب تحققاً.'
    );
  }

  const title =
    itemStruct.desc?.trim() ||
    $('meta[property="og:title"]').attr('content')?.trim() ||
    'فيديو تيك توك';
  const uploader =
    itemStruct.author?.nickname ||
    itemStruct.author?.uniqueId ||
    'TikTok';
  const thumbnail =
    itemStruct.video.originCover ||
    itemStruct.video.cover ||
    itemStruct.video.dynamicCover ||
    $('meta[property="og:image"]').attr('content') ||
    null;
  const duration = Number(itemStruct.video.duration) || 0;

  const rawCandidates: Array<{
    url: string;
    height: number | null;
    width: number | null;
    tbr: number | null;
    size: number | null;
    label: string;
  }> = [];

  const bitrateInfo = Array.isArray(itemStruct.video.bitrateInfo)
    ? itemStruct.video.bitrateInfo
    : [];

  for (const bi of bitrateInfo) {
    const addr = bi.PlayAddr?.UrlList?.[0];
    if (!addr || !addr.startsWith('http')) continue;
    const h = bi.PlayAddr?.Height || itemStruct.video.height || null;
    const w = bi.PlayAddr?.Width || itemStruct.video.width || null;
    const tbr = bi.Bitrate ? Math.round(bi.Bitrate / 1000) : null;
    const sz = bi.PlayAddr?.DataSize ? Number(bi.PlayAddr.DataSize) : null;
    rawCandidates.push({
      url: addr,
      height: h,
      width: w,
      tbr,
      size: sz && Number.isFinite(sz) && sz > 0 ? sz : null,
      label: h ? qualityTagForHeight(h) : bi.GearName || 'جودة MP4',
    });
  }

  const fallbackAddrs = [
    itemStruct.video.downloadAddr,
    itemStruct.video.playAddr,
  ].filter((u): u is string => Boolean(u && u.startsWith('http')));

  for (const fbUrl of fallbackAddrs) {
    if (!rawCandidates.some((c) => c.url === fbUrl)) {
      const h = itemStruct.video.height || null;
      rawCandidates.push({
        url: fbUrl,
        height: h,
        width: itemStruct.video.width || null,
        tbr: null,
        size: null,
        label: h ? qualityTagForHeight(h) : 'الجودة القياسية (MP4)',
      });
    }
  }

  const seenUrls = new Set<string>();
  const uniqueVideos = rawCandidates.filter((c) => {
    if (seenUrls.has(c.url)) return false;
    seenUrls.add(c.url);
    return true;
  });

  if (uniqueVideos.length === 0) {
    throw new Error('لم يتم العثور على روابط تشغيل صالحة في صفحة تيك توك.');
  }

  await Promise.all(
    uniqueVideos.slice(0, 4).map(async (v) => {
      if (!v.size) {
        v.size = await probeContentLength(v.url, 1100, probeHeaders);
      }
    })
  );

  uniqueVideos.sort(
    (a, b) => (b.height || 0) - (a.height || 0) || (b.tbr || 0) - (a.tbr || 0)
  );

  const top = uniqueVideos[0];
  const formats: ExtractedFormat[] = [
    {
      id: 'original-best',
      label: `الجودة الأصلية الأعلى (${top.label})`,
      height: top.height,
      width: top.width,
      fps: null,
      ext: 'mp4',
      vcodec: 'h264',
      acodec: 'aac',
      tbr: top.tbr,
      filesize: top.size,
      hasVideo: true,
      hasAudio: true,
      isOriginalBest: true,
      directUrl: top.url,
      clientHint: 'tiktok',
      cookieToken,
      mode: 'video',
    },
    ...uniqueVideos.map((v, idx) => ({
      id: `tt-mp4-${idx}`,
      label: v.tbr ? `${v.label} · ${v.tbr} kbps` : v.label,
      height: v.height,
      width: v.width,
      fps: null,
      ext: 'mp4',
      vcodec: 'h264',
      acodec: 'aac',
      tbr: v.tbr,
      filesize: v.size,
      hasVideo: true,
      hasAudio: true,
      isOriginalBest: false,
      directUrl: v.url,
      clientHint: 'tiktok' as ClientUaHint,
      cookieToken,
      mode: 'video' as ExtractedMode,
    })),
  ];

  const musicUrl = itemStruct.music?.playUrl;
  if (musicUrl && musicUrl.startsWith('http')) {
    const audioSize = await probeContentLength(musicUrl, 900, probeHeaders);
    formats.push({
      id: 'tt-audio-mp3',
      label: 'تحميل الصوت الأصلي MP3',
      height: null,
      width: null,
      fps: null,
      ext: 'mp3',
      vcodec: null,
      acodec: 'mp3',
      tbr: 192,
      filesize: audioSize,
      hasVideo: false,
      hasAudio: true,
      isOriginalBest: false,
      directUrl: musicUrl,
      bitrate: 192,
      clientHint: 'tiktok',
      cookieToken,
      mode: 'audio',
    });
  } else {
    formats.push({
      id: 'tt-audio-mp3',
      label: 'استخراج الصوت MP3 / M4A',
      height: null,
      width: null,
      fps: null,
      ext: 'mp3',
      vcodec: null,
      acodec: 'mp3',
      tbr: 192,
      filesize: null,
      hasVideo: false,
      hasAudio: true,
      isOriginalBest: false,
      directUrl: top.url,
      bitrate: 192,
      clientHint: 'tiktok',
      cookieToken,
      mode: 'audio',
    });
  }

  return {
    id: itemStruct.id || String(Date.now()),
    title,
    thumbnail,
    duration,
    uploader,
    webpage_url: finalUrl,
    extractor: 'TikTok',
    mediaType: 'video',
    formats,
  };
}

// ---------------------------------------------------------------------------
// 5. X / Twitter Syndication Extractor
// ---------------------------------------------------------------------------
async function extractTwitterSyndication(
  url: string
): Promise<ExtractedMediaResult | null> {
  const match = /\/status\/(\d+)/.exec(url);
  if (!match) return null;
  const tweetId = match[1];
  const synUrl = `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=x`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const { response } = await safeFetch(synUrl, {
      headers: {
        'User-Agent': DESKTOP_UA,
        Accept: 'application/json',
        Referer: 'https://platform.twitter.com/',
      },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      text?: string;
      user?: { name?: string; screen_name?: string };
      mediaDetails?: Array<{
        type?: string;
        media_url_https?: string;
        original_info?: { width?: number; height?: number };
        video_info?: {
          duration_millis?: number;
          variants?: Array<{
            bitrate?: number;
            content_type?: string;
            url?: string;
          }>;
        };
      }>;
    };

    const mediaList = data.mediaDetails || [];
    const videoMedia = mediaList.find(
      (m) => m.type === 'video' || m.type === 'animated_gif'
    );
    const photoMedia = mediaList.find((m) => m.type === 'photo');

    if (videoMedia && videoMedia.video_info?.variants?.length) {
      const mp4s = videoMedia.video_info.variants
        .filter((v) => v.content_type === 'video/mp4' && v.url)
        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

      if (!mp4s.length) return null;
      const duration = Math.round(
        (videoMedia.video_info.duration_millis || 0) / 1000
      );

      const formats: ExtractedFormat[] = [];
      const top = mp4s[0];
      const sizes = await Promise.all(
        mp4s.slice(0, 4).map((v) => probeContentLength(v.url!, 1000))
      );

      formats.push({
        id: 'original-best',
        label: `الجودة الأصلية الأعلى (${
          top.bitrate ? `${Math.round(top.bitrate / 1000)} kbps` : 'HD'
        })`,
        height: videoMedia.original_info?.height || null,
        width: videoMedia.original_info?.width || null,
        fps: null,
        ext: 'mp4',
        vcodec: 'h264',
        acodec: 'aac',
        tbr: top.bitrate ? Math.round(top.bitrate / 1000) : null,
        filesize: sizes[0],
        hasVideo: true,
        hasAudio: true,
        isOriginalBest: true,
        directUrl: top.url!,
        clientHint: 'default',
        mode: 'video',
      });

      mp4s.slice(0, 4).forEach((v, idx) => {
        const resMatch = /\/(\d+)x(\d+)\//.exec(v.url!);
        const h = resMatch ? Number(resMatch[2]) : null;
        const w = resMatch ? Number(resMatch[1]) : null;
        formats.push({
          id: `x-mp4-${idx}`,
          label: h
            ? qualityTagForHeight(h)
            : `MP4 (${Math.round((v.bitrate || 0) / 1000)} kbps)`,
          height: h,
          width: w,
          fps: null,
          ext: 'mp4',
          vcodec: 'h264',
          acodec: 'aac',
          tbr: v.bitrate ? Math.round(v.bitrate / 1000) : null,
          filesize: sizes[idx] ?? null,
          hasVideo: true,
          hasAudio: true,
          isOriginalBest: false,
          directUrl: v.url!,
          clientHint: 'default',
          mode: 'video',
        });
      });

      formats.push({
        id: 'x-audio-mp3',
        label: 'تحميل كملف صوتي MP3 (192kbps)',
        height: null,
        width: null,
        fps: null,
        ext: 'mp3',
        vcodec: null,
        acodec: 'mp3',
        tbr: 192,
        filesize: null,
        hasVideo: false,
        hasAudio: true,
        isOriginalBest: false,
        directUrl: top.url!,
        bitrate: 192,
        clientHint: 'default',
        mode: 'audio',
      });

      return {
        id: tweetId,
        title: data.text?.slice(0, 120) || `منشور X #${tweetId}`,
        thumbnail: videoMedia.media_url_https || null,
        duration,
        uploader: data.user?.name || data.user?.screen_name || 'X (Twitter)',
        webpage_url: url,
        extractor: 'X / Twitter',
        mediaType: 'video',
        formats,
      };
    }

    if (photoMedia?.media_url_https) {
      const size = await probeContentLength(photoMedia.media_url_https, 1000);
      return {
        id: tweetId,
        title: data.text?.slice(0, 120) || `صورة X #${tweetId}`,
        thumbnail: photoMedia.media_url_https,
        duration: 0,
        uploader: data.user?.name || 'X (Twitter)',
        webpage_url: url,
        extractor: 'X / Twitter',
        mediaType: 'image',
        formats: [
          {
            id: 'x-photo-orig',
            label: `الجودة الأصلية الأعلى (${
              photoMedia.original_info?.width || ''
            }×${photoMedia.original_info?.height || ''})`,
            height: photoMedia.original_info?.height || null,
            width: photoMedia.original_info?.width || null,
            fps: null,
            ext: 'jpg',
            vcodec: null,
            acodec: null,
            tbr: null,
            filesize: size,
            hasVideo: false,
            hasAudio: false,
            isOriginalBest: true,
            directUrl: photoMedia.media_url_https,
            clientHint: 'default',
            mode: 'image',
          },
        ],
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 4. Facebook, TikTok & Generic HTML / OpenGraph / JSON-LD / Direct Media
// ---------------------------------------------------------------------------
async function extractHtmlOrDirectMedia(
  url: string,
  platform: string
): Promise<ExtractedMediaResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 11000);

  let response: Response;
  let finalUrl: string;
  try {
    const result = await safeFetch(url, {
      method: 'GET',
      headers: buildNavigateHeaders(platform === 'tiktok' ? DESKTOP_UA : MOBILE_UA),
      signal: controller.signal,
    });
    response = result.response;
    finalUrl = result.finalUrl;
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(
      `المنصة رفضت الوصول للرابط (HTTP ${response.status}). قد يكون الفيديو خاصاً أو محمياً.`
    );
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const contentLength = Number(response.headers.get('content-length')) || null;

  if (
    contentType.startsWith('video/') ||
    contentType.startsWith('audio/') ||
    contentType.startsWith('image/')
  ) {
    await response.body?.cancel().catch(() => {});
    const mode: ExtractedMode = contentType.startsWith('image/')
      ? 'image'
      : contentType.startsWith('audio/')
      ? 'audio'
      : 'video';
    const ext =
      contentType.split('/')[1]?.split(';')[0] ||
      (mode === 'image' ? 'jpg' : mode === 'audio' ? 'mp3' : 'mp4');
    const filename =
      decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || '') ||
      `ملف_${platform}`;

    const formats: ExtractedFormat[] = [
      {
        id: 'original-best',
        label: `الجودة الأصلية الأعلى (${ext.toUpperCase()})`,
        height: null,
        width: null,
        fps: null,
        ext,
        vcodec: mode === 'video' ? ext : null,
        acodec: mode !== 'image' ? ext : null,
        tbr: null,
        filesize: contentLength,
        hasVideo: mode === 'video',
        hasAudio: mode !== 'image',
        isOriginalBest: true,
        directUrl: finalUrl,
        clientHint: 'default',
        mode,
      },
    ];

    if (mode === 'video') {
      formats.push({
        id: 'direct-audio-mp3',
        label: 'تحميل كملف صوتي MP3',
        height: null,
        width: null,
        fps: null,
        ext: 'mp3',
        vcodec: null,
        acodec: 'mp3',
        tbr: 192,
        filesize: null,
        hasVideo: false,
        hasAudio: true,
        isOriginalBest: false,
        directUrl: finalUrl,
        bitrate: 192,
        clientHint: 'default',
        mode: 'audio',
      });
    }

    return {
      id: String(Date.now()),
      title: filename,
      thumbnail: mode === 'image' ? finalUrl : null,
      duration: 0,
      uploader: new URL(finalUrl).hostname,
      webpage_url: finalUrl,
      extractor: 'Direct Media',
      mediaType: mode,
      formats,
    };
  }

  let html = await response.text();
  let $ = cheerio.load(html);

  // If Facebook mobile HTML didn't expose embedded video JSON, try desktop UA once
  if (
    platform === 'facebook' &&
    !/(playable_url|browser_native_hd_url|hd_src|sd_src)/.test(html)
  ) {
    const fbDesktopCtrl = new AbortController();
    const fbTimer = setTimeout(() => fbDesktopCtrl.abort(), 7000);
    try {
      const fbDesk = await safeFetch(finalUrl, {
        method: 'GET',
        headers: buildNavigateHeaders(DESKTOP_UA),
        signal: fbDesktopCtrl.signal,
      });
      if (fbDesk.response.ok) {
        html = await fbDesk.response.text();
        $ = cheerio.load(html);
      }
    } catch {
      // keep mobile html
    } finally {
      clearTimeout(fbTimer);
    }
  }

  let title =
    $('meta[property="og:title"]').attr('content') ||
    $('meta[name="twitter:title"]').attr('content') ||
    $('title').text().trim() ||
    new URL(finalUrl).hostname;

  let thumbnail =
    $('meta[property="og:image"]').attr('content') ||
    $('meta[name="twitter:image"]').attr('content') ||
    null;

  let duration = 0;
  let uploader = new URL(finalUrl).hostname;
  const videoCandidates: Array<{
    url: string;
    label: string;
    height: number | null;
    size: number | null;
  }> = [];
  let audioUrl: string | null = null;

  // TikTok __UNIVERSAL_DATA_FOR_REHYDRATION__ + SIGI_STATE
  if (platform === 'tiktok') {
    const univScript = $('#__UNIVERSAL_DATA_FOR_REHYDRATION__').html();
    if (univScript) {
      try {
        const json = JSON.parse(univScript);
        const itemStruct =
          json?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo
            ?.itemStruct;
        if (itemStruct) {
          title = itemStruct.desc || title;
          uploader = itemStruct.author?.nickname || uploader;
          duration = Number(itemStruct.video?.duration) || 0;
          thumbnail = itemStruct.video?.cover || thumbnail;

          const bitrateInfo = Array.isArray(itemStruct.video?.bitrateInfo)
            ? itemStruct.video.bitrateInfo
            : [];
          for (const bi of bitrateInfo) {
            const addr = bi?.PlayAddr?.UrlList?.[0];
            if (addr) {
              const h = bi?.PlayAddr?.Height || itemStruct.video?.height || null;
              const sz = Number(bi?.PlayAddr?.DataSize) || null;
              videoCandidates.push({
                url: addr,
                label: qualityTagForHeight(h),
                height: h,
                size: sz,
              });
            }
          }
          const directAddr =
            itemStruct.video?.downloadAddr || itemStruct.video?.playAddr;
          if (!videoCandidates.length && directAddr) {
            videoCandidates.push({
              url: directAddr,
              label: qualityTagForHeight(itemStruct.video?.height || null),
              height: itemStruct.video?.height || null,
              size: null,
            });
          }
          if (itemStruct.music?.playUrl) {
            audioUrl = itemStruct.music.playUrl;
          }
        }
      } catch {
        // fallback below
      }
    }
  }

  // JSON-LD VideoObject parser for external sites
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const parsed = JSON.parse($(el).html() || '{}');
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const obj of items) {
        if (obj?.['@type'] === 'VideoObject' && obj.contentUrl) {
          const abs = new URL(obj.contentUrl, finalUrl).toString();
          videoCandidates.push({
            url: abs,
            label: 'فيديو صفحة الويب (MP4)',
            height: Number(obj.height) || null,
            size: null,
          });
          if (!title && obj.name) title = obj.name;
          if (!thumbnail && obj.thumbnailUrl) {
            thumbnail = Array.isArray(obj.thumbnailUrl)
              ? obj.thumbnailUrl[0]
              : obj.thumbnailUrl;
          }
        }
      }
    } catch {
      // ignore invalid JSON-LD
    }
  });

  // OpenGraph / Twitter / HTML5 <video>
  const ogVideo =
    $('meta[property="og:video:secure_url"]').attr('content') ||
    $('meta[property="og:video"]').attr('content') ||
    $('meta[property="og:video:url"]').attr('content') ||
    $('meta[name="twitter:player:stream"]').attr('content') ||
    $('video source').first().attr('src') ||
    $('video').first().attr('src');

  if (ogVideo) {
    try {
      const abs = new URL(ogVideo, finalUrl).toString();
      videoCandidates.push({
        url: abs,
        label: 'الجودة المتاحة (MP4)',
        height:
          Number($('meta[property="og:video:height"]').attr('content')) || null,
        size: null,
      });
    } catch {
      // ignore invalid URL
    }
  }

  // Facebook & Instagram regex fields for HD & SD streams
  const hdMatches = [
    ...html.matchAll(
      /"(?:playable_url_quality_hd|browser_native_hd_url|hd_src)"\s*:\s*"([^"]+)"/g
    ),
  ];
  for (const m of hdMatches) {
    const u = unescapeEmbeddedUrl(m[1]);
    if (u.startsWith('http')) {
      videoCandidates.push({
        url: u,
        label: '1080p / HD جودة عالية',
        height: 1080,
        size: null,
      });
    }
  }

  const sdMatches = [
    ...html.matchAll(
      /"(?:playable_url|browser_native_sd_url|sd_src|video_url)"\s*:\s*"([^"]+)"/g
    ),
  ];
  for (const m of sdMatches) {
    const u = unescapeEmbeddedUrl(m[1]);
    if (u.startsWith('http')) {
      videoCandidates.push({
        url: u,
        label: '480p / SD جودة قياسية',
        height: 480,
        size: null,
      });
    }
  }

  const seenUrls = new Set<string>();
  const uniqueVideos = videoCandidates.filter((c) => {
    if (!c.url || seenUrls.has(c.url)) return false;
    seenUrls.add(c.url);
    return true;
  });

  if (uniqueVideos.length > 0) {
    await Promise.all(
      uniqueVideos.slice(0, 3).map(async (v) => {
        if (!v.size) {
          v.size = await probeContentLength(v.url, 1000);
        }
      })
    );

    uniqueVideos.sort((a, b) => (b.height || 0) - (a.height || 0));

    const formats: ExtractedFormat[] = [];
    const top = uniqueVideos[0];
    formats.push({
      id: 'original-best',
      label: `الجودة الأصلية الأعلى (${top.label})`,
      height: top.height,
      width: null,
      fps: null,
      ext: 'mp4',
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

    uniqueVideos.forEach((v, idx) => {
      formats.push({
        id: `vid-${idx}`,
        label: v.label,
        height: v.height,
        width: null,
        fps: null,
        ext: 'mp4',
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

    formats.push({
      id: 'extracted-mp3',
      label: 'تحميل كملف صوتي MP3 / M4A',
      height: null,
      width: null,
      fps: null,
      ext: 'mp3',
      vcodec: null,
      acodec: 'mp3',
      tbr: 192,
      filesize: audioUrl ? await probeContentLength(audioUrl, 900) : null,
      hasVideo: false,
      hasAudio: true,
      isOriginalBest: false,
      directUrl: audioUrl || top.url,
      bitrate: 192,
      clientHint: 'default',
      mode: 'audio',
    });

    return {
      id: String(Date.now()),
      title: title.trim(),
      thumbnail: thumbnail ? new URL(thumbnail, finalUrl).toString() : null,
      duration,
      uploader,
      webpage_url: finalUrl,
      extractor: platform.toUpperCase(),
      mediaType: 'video',
      formats,
    };
  }

  if (thumbnail) {
    const absImg = new URL(thumbnail, finalUrl).toString();
    const imgSize = await probeContentLength(absImg, 1000);
    return {
      id: String(Date.now()),
      title: title.trim(),
      thumbnail: absImg,
      duration: 0,
      uploader,
      webpage_url: finalUrl,
      extractor: platform.toUpperCase(),
      mediaType: 'image',
      formats: [
        {
          id: 'original-best',
          label: 'الصورة الأصلية الأعلى',
          height: null,
          width: null,
          fps: null,
          ext: 'jpg',
          vcodec: null,
          acodec: null,
          tbr: null,
          filesize: imgSize,
          hasVideo: false,
          hasAudio: false,
          isOriginalBest: true,
          directUrl: absImg,
          clientHint: 'default',
          mode: 'image',
        },
      ],
    };
  }

  throw new Error(
    'لم يتم العثور على فيديو أو صورة قابلة للاستخراج في هذا الرابط. قد يكون الفيديو خاصاً أو محمياً بجدار تسجيل الدخول.'
  );
}

// ---------------------------------------------------------------------------
// 5. Fast Webpage Media Scanner (for Home Tab Custom URL Bar)
// ---------------------------------------------------------------------------
export async function scanWebpageMedia(
  rawUrl: string
): Promise<WebpageScanResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);

  let response: Response;
  let finalUrl: string;
  try {
    const res = await safeFetch(rawUrl, {
      method: 'GET',
      headers: buildNavigateHeaders(MOBILE_UA),
      signal: controller.signal,
    });
    response = res.response;
    finalUrl = res.finalUrl;
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(`تعذر فتح الصفحة (${response.status}).`);
  }

  const ct = (response.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('text/html')) {
    await response.body?.cancel().catch(() => {});
    const isImg = ct.startsWith('image/');
    const ext = ct.split('/')[1]?.split(';')[0] || (isImg ? 'jpg' : 'mp4');
    return {
      pageUrl: finalUrl,
      title: decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || 'ملف مباشر'),
      items: [
        {
          id: 'direct-0',
          kind: isImg ? 'image' : 'video',
          title: 'ملف وسائط مباشر',
          url: finalUrl,
          ext,
          filesize: Number(response.headers.get('content-length')) || null,
        },
      ],
    };
  }

  const html = await readResponseTextLimited(response, 1024 * 1024);
  const $ = cheerio.load(html);
  const title =
    $('meta[property="og:title"]').attr('content') ||
    $('title').text().trim() ||
    new URL(finalUrl).hostname;

  const seen = new Set<string>();
  const items: ScannedMediaAsset[] = [];

  const addItem = (
    rawSrc: string | undefined,
    kind: 'video' | 'image',
    itemTitle: string
  ) => {
    if (!rawSrc || rawSrc.startsWith('data:') || rawSrc.startsWith('blob:')) {
      return;
    }
    try {
      const abs = new URL(rawSrc, finalUrl).toString();
      if (!/^https:\/\//i.test(abs) || seen.has(abs)) return;
      seen.add(abs);
      const extMatch = /\.([a-z0-9]{2,5})(?:$|\?)/i.exec(abs);
      const ext = extMatch
        ? extMatch[1].toLowerCase()
        : kind === 'image'
        ? 'jpg'
        : 'mp4';
      items.push({
        id: `scan-${items.length}`,
        kind,
        title: itemTitle.trim() || (kind === 'video' ? 'فيديو مكتشف' : 'صورة مكتشفة'),
        url: abs,
        ext,
        filesize: null,
      });
    } catch {
      // ignore invalid URL
    }
  };

  addItem(
    $('meta[property="og:video:secure_url"]').attr('content') ||
      $('meta[property="og:video"]').attr('content'),
    'video',
    `${title} (فيديو)`
  );

  $('video, video source').each((idx, el) => {
    addItem($(el).attr('src'), 'video', `فيديو #${idx + 1}`);
  });

  addItem(
    $('meta[property="og:image"]').attr('content'),
    'image',
    `${title} (صورة رئيسية)`
  );

  $('img').each((idx, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src');
    const alt = $(el).attr('alt') || `صورة #${idx + 1}`;
    if (src && !/favicon|sprite|icon|logo/i.test(src)) {
      addItem(src, 'image', alt);
    }
  });

  return {
    pageUrl: finalUrl,
    title: title.trim(),
    items: items.slice(0, 24),
  };
}

// ---------------------------------------------------------------------------
// Unified Entrypoint
// ---------------------------------------------------------------------------
export async function extractMediaMetadata(
  rawUrl: string
): Promise<ExtractedMediaResult> {
  const parsedInitial = new URL(rawUrl);
  const initialPlatform = detectPlatform(parsedInitial.hostname);

  if (initialPlatform === 'youtube') {
    return extractYouTube(rawUrl);
  }
  if (initialPlatform === 'instagram') {
    return extractInstagram(rawUrl);
  }
  if (initialPlatform === 'facebook') {
    return extractFacebook(rawUrl);
  }
  if (initialPlatform === 'tiktok') {
    return extractTikTok(rawUrl);
  }
  if (initialPlatform === 'twitter') {
    const synResult = await extractTwitterSyndication(rawUrl);
    if (synResult) return synResult;
    throw new Error(
      'لم يتم العثور على فيديو أو صورة في تغريدة X. تأكد أن المنشور عام ويحتوي على وسائط.'
    );
  }

  // Resolve short links / check direct media headers
  const headController = new AbortController();
  const headTimer = setTimeout(() => headController.abort(), 2500);
  const { response: headCheck, finalUrl } = await safeFetch(rawUrl, {
    method: 'HEAD',
    headers: { 'User-Agent': MOBILE_UA },
    signal: headController.signal,
  })
    .catch(() => ({ response: null as unknown as Response, finalUrl: rawUrl }))
    .finally(() => clearTimeout(headTimer));

  if (headCheck) {
    await headCheck.body?.cancel().catch(() => {});
  }

  if (headCheck && headCheck.ok) {
    const ct = (headCheck.headers.get('content-type') || '').toLowerCase();
    if (
      ct.startsWith('video/') ||
      ct.startsWith('audio/') ||
      ct.startsWith('image/')
    ) {
      return extractHtmlOrDirectMedia(finalUrl, 'direct');
    }
  }

  const parsed = new URL(finalUrl);
  const platform = detectPlatform(parsed.hostname);

  if (platform === 'youtube') {
    return extractYouTube(finalUrl);
  }

  if (platform === 'instagram') {
    return extractInstagram(finalUrl);
  }

  if (platform === 'facebook') {
    return extractFacebook(finalUrl);
  }

  if (platform === 'tiktok') {
    return extractTikTok(finalUrl);
  }

  if (platform === 'twitter') {
    const synResult = await extractTwitterSyndication(finalUrl);
    if (synResult) return synResult;
    throw new Error(
      'لم يتم العثور على فيديو أو صورة في تغريدة X. تأكد أن المنشور عام ويحتوي على وسائط.'
    );
  }

  return extractHtmlOrDirectMedia(finalUrl, platform);
}
