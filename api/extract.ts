import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  UNIFIED_EXTRACTION_FAILURE_MESSAGE,
  detectPlatformFromUrl,
  fetchTikTokOEmbed,
  normalizeTikTokUrl,
  runOrchestratedExtraction,
  type ExtractionPhase,
} from './_lib/orchestrator.ts';
import {
  parseYouTubeVideoId,
  type ExtractedMediaResult,
} from './_lib/extractors.ts';
import { validatePublicHttpUrl } from './_lib/urlGuard.ts';

interface YouTubeDataApiThumbnail {
  url?: string;
  width?: number;
  height?: number;
}

interface YouTubeDataApiItem {
  id?: string;
  snippet?: {
    title?: string;
    channelTitle?: string;
    thumbnails?: {
      maxres?: YouTubeDataApiThumbnail;
      standard?: YouTubeDataApiThumbnail;
      high?: YouTubeDataApiThumbnail;
      medium?: YouTubeDataApiThumbnail;
      default?: YouTubeDataApiThumbnail;
    };
  };
  contentDetails?: {
    duration?: string;
  };
}

function parseIso8601Duration(iso?: string): number {
  if (!iso) return 0;
  const match =
    /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(iso.trim());
  if (!match) return 0;
  const days = Number(match[1] || 0);
  const hours = Number(match[2] || 0);
  const minutes = Number(match[3] || 0);
  const seconds = Number(match[4] || 0);
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

function pickBestThumbnail(
  thumbs?: NonNullable<YouTubeDataApiItem['snippet']>['thumbnails'],
  videoId?: string
): string | null {
  const ordered = [
    thumbs?.maxres?.url,
    thumbs?.standard?.url,
    thumbs?.high?.url,
    thumbs?.medium?.url,
    thumbs?.default?.url,
  ];
  for (const url of ordered) {
    if (url) return url;
  }
  return videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : null;
}

async function fetchYouTubeOfficialMetadata(
  videoId: string,
  webpageUrl: string,
  apiKey: string
): Promise<ExtractedMediaResult | null> {
  const endpoint = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&id=${encodeURIComponent(
    videoId
  )}&key=${encodeURIComponent(apiKey)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as { items?: YouTubeDataApiItem[] };
    const item = payload.items?.[0];
    if (!item) return null;

    return {
      id: videoId,
      title: item.snippet?.title?.trim() || 'فيديو يوتيوب',
      thumbnail: pickBestThumbnail(item.snippet?.thumbnails, videoId),
      duration: parseIso8601Duration(item.contentDetails?.duration),
      uploader: item.snippet?.channelTitle?.trim() || 'YouTube',
      webpage_url: webpageUrl,
      extractor: 'YouTube Data API v3',
      mediaType: 'video',
      embedUrl: `https://www.youtube.com/embed/${videoId}`,
      metadataOnly: true,
      notice:
        'تم جلب البيانات الرسمية للفيديو بنجاح، بينما يقيّد يوتيوب سحب روابط البث المباشر (MP4) من خوادم السحابة.',
      formats: [],
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeIdList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input
    .filter((v): v is string => typeof v === 'string' && /^[a-z0-9-]{2,24}$/i.test(v))
    .slice(0, 64);
}

function parsePhase(raw: unknown): ExtractionPhase {
  if (raw === 'platform' || raw === 'fallback') return raw;
  return 'primary';
}

function defaultCounts() {
  return {
    total: 0,
    skippedByClient: 0,
    http403: 0,
    http429: 0,
    challenge: 0,
    parseFailed: 0,
    timeout: 0,
  };
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'الطريقة غير مدعومة. استخدم POST.' });
  }

  const rawUrl = req.body?.url;
  const validUrl = await validatePublicHttpUrl(rawUrl);
  if (!validUrl) {
    return res.status(400).json({
      error: 'الرابط غير صالح. يرجى إدخال رابط موقع أو فيديو عام يبدأ بـ https://',
    });
  }

  let targetUrl = validUrl.toString();
  const requestStartedAt = Date.now();
  const phase = parsePhase(req.body?.phase);
  const skipIds = sanitizeIdList(req.body?.skipIds ?? req.body?.excludeProviderIds);
  const prioritizeProviderIds = sanitizeIdList(req.body?.prioritizeProviderIds);
  const batchOffset = Math.max(0, Math.min(60, Number(req.body?.batchOffset) || 0));
  const batchSize = Math.max(1, Math.min(3, Number(req.body?.batchSize) || 3));

  const detectedPlatform = detectPlatformFromUrl(targetUrl);
  const isTikTok = detectedPlatform === 'tiktok';
  const isYouTube = detectedPlatform === 'youtube';
  const youtubeApiKey = process.env.YOUTUBE_API_KEY?.trim();

  // Normalize & expand short TikTok links (vt/vm/tiktok.com/t/...) before extraction
  let isTikTokPhotoPost = false;
  if (isTikTok) {
    const normalized = await normalizeTikTokUrl(targetUrl);
    if (!normalized.ok && normalized.wasShortUrl) {
      return res.status(422).json({
        error: 'تعذر فتح الرابط المختصر من تيك توك. يرجى نسخ الرابط الكامل والمحاولة مرة أخرى.',
        succeededId: null,
        failedIds: [],
        blockedIds: [],
        nextOffset: 0,
        hasMoreInPhase: false,
        phase,
        diagnosticCode: 'short_url_resolve_failed',
        counts: defaultCounts(),
      });
    }
    targetUrl = normalized.canonicalUrl;
    isTikTokPhotoPost = normalized.isPhotoPost;
  }

  // Official YouTube Data API v3 metadata during primary phase (non-blocking)
  let officialMeta: ExtractedMediaResult | null = null;
  if (phase === 'primary' && isYouTube && youtubeApiKey) {
    const videoId = parseYouTubeVideoId(targetUrl);
    if (!videoId) {
      return res.status(422).json({
        error: 'لم يتم التعرف على معرّف فيديو يوتيوب في الرابط.',
        succeededId: null,
        failedIds: [],
        blockedIds: [],
        diagnosticCode: 'private_or_unavailable',
      });
    }
    officialMeta = await fetchYouTubeOfficialMetadata(
      videoId,
      targetUrl,
      youtubeApiKey
    );
  }

  try {
    const outcome = await runOrchestratedExtraction(targetUrl, {
      phase,
      skipIds: phase === 'primary' ? [] : skipIds,
      prioritizeProviderIds,
      batchOffset,
      batchSize,
      requestStartedAt,
    });

    if (outcome.ok) {
      const merged = officialMeta
        ? {
            ...outcome.payload,
            title: officialMeta.title,
            thumbnail: officialMeta.thumbnail || outcome.payload.thumbnail,
            duration: officialMeta.duration || outcome.payload.duration,
            uploader: officialMeta.uploader || outcome.payload.uploader,
            embedUrl: officialMeta.embedUrl,
            metadataOnly: false,
            notice: null,
          }
        : outcome.payload;
      return res.status(200).json(merged);
    }

    // Return lightweight official preview metadata on primary miss for YouTube
    if (officialMeta) {
      return res.status(200).json({
        ...officialMeta,
        succeededId: 'yt-official-meta',
        failedIds: outcome.payload.failedIds,
        blockedIds: outcome.payload.blockedIds,
        _meta: {
          succeededId: 'yt-official-meta',
          failedIds: outcome.payload.failedIds,
          blockedIds: outcome.payload.blockedIds,
          phase: 'primary',
          latencyMs: Date.now() - requestStartedAt,
        },
      });
    }

    // For TikTok failures on final/fallback check, consult oEmbed to distinguish private/deleted posts
    if (isTikTok && (phase === 'fallback' || (!outcome.payload.hasMoreInPhase && phase === 'platform'))) {
      const oembed = await fetchTikTokOEmbed(targetUrl);
      if (oembed && !oembed.available) {
        return res.status(422).json({
          ...outcome.payload,
          error: 'هذا المقطع من تيك توك خاص أو محذوف أو غير متاح للعامة.',
          diagnosticCode: 'private_or_unavailable',
        });
      }
      if (isTikTokPhotoPost && !outcome.payload.deadlineReached) {
        return res.status(422).json({
          ...outcome.payload,
          diagnosticCode: 'photo_post_unsupported',
        });
      }
    }

    return res.status(422).json(outcome.payload);
  } catch {
    if (officialMeta) {
      return res.status(200).json({
        ...officialMeta,
        succeededId: 'yt-official-meta',
        failedIds: [],
        blockedIds: [],
      });
    }
    return res.status(422).json({
      error: UNIFIED_EXTRACTION_FAILURE_MESSAGE,
      succeededId: null,
      failedIds: [],
      blockedIds: [],
      nextOffset: batchOffset + batchSize,
      hasMoreInPhase: false,
      phase,
      diagnosticCode: 'no_media_links_parsed',
      counts: { ...defaultCounts(), parseFailed: 1 },
    });
  }
}
