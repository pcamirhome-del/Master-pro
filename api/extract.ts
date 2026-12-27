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
import {
  MAX_SKIP_IDS,
  createInstanceRateLimiter,
  enforceSameOriginCors,
  isProductionRuntime,
  sanitizeMediaResultForClient,
  validateJsonPostRequest,
} from './_lib/httpSecurity.ts';
import { PROVIDER_REGISTRY } from './_lib/providerRegistry.ts';
import { validatePublicHttpUrl } from './_lib/urlGuard.ts';

const KNOWN_PROVIDER_IDS = new Set(PROVIDER_REGISTRY.map((p) => p.id));

const isRateLimited = createInstanceRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 30,
});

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
    if (url && url.startsWith('https://')) return url;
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

export function sanitizeIdList(
  input: unknown,
  knownOnly = false,
  maxItems = MAX_SKIP_IDS
): string[] {
  if (!Array.isArray(input)) return [];
  const unique = new Set<string>();
  for (const v of input) {
    if (typeof v !== 'string' || !/^[a-z0-9-]{2,24}$/i.test(v)) continue;
    if (knownOnly && !KNOWN_PROVIDER_IDS.has(v)) continue;
    unique.add(v);
    if (unique.size >= maxItems) break;
  }
  return Array.from(unique);
}

function parsePhase(raw: unknown): ExtractionPhase {
  if (raw === 'platform' || raw === 'fallback') return raw;
  return 'primary';
}

function defaultCounts(phase: ExtractionPhase, elapsedMs = 0) {
  return {
    total: 0,
    skippedByClient: 0,
    attempted: 0,
    succeeded: 0,
    http403: 0,
    http429: 0,
    challenge: 0,
    parseFailed: 0,
    timeout: 0,
    otherFailed: 0,
    cancelled: 0,
    deadlineReached: false,
    elapsedMs,
    phase,
    notYetAttempted: 0,
  };
}

function formatSuccessPayloadForEnv(
  raw: ExtractedMediaResult & {
    succeededId?: string | null;
    failedIds?: string[];
    blockedIds?: string[];
    counts?: unknown;
    _meta?: unknown;
  }
) {
  const sanitized = sanitizeMediaResultForClient(raw);
  if (isProductionRuntime()) {
    // Strip internal provider IDs, counts, and meta from production success payloads
    const {
      succeededId: _sid,
      failedIds: _fid,
      blockedIds: _bid,
      counts: _counts,
      _meta: _meta,
      ...publicMedia
    } = sanitized;
    return publicMedia;
  }
  return sanitized;
}

function formatFailurePayloadForEnv(payload: Record<string, unknown>) {
  if (isProductionRuntime()) {
    return {
      error:
        typeof payload.error === 'string'
          ? payload.error
          : UNIFIED_EXTRACTION_FAILURE_MESSAGE,
      nextOffset: typeof payload.nextOffset === 'number' ? payload.nextOffset : 0,
      hasMoreInPhase: Boolean(payload.hasMoreInPhase),
      phase: payload.phase || 'platform',
      deadlineReached: Boolean(payload.deadlineReached),
      diagnosticCode: payload.diagnosticCode || 'no_media_links_parsed',
      ...(payload.skippedReason ? { skippedReason: payload.skippedReason } : {}),
      counts: payload.counts,
    };
  }
  return payload;
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  if (!enforceSameOriginCors(req, res)) return;

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (!validateJsonPostRequest(req, res)) return;

  if (isRateLimited(req)) {
    return res.status(429).json({
      error: 'تم إرسال عدد كبير من الطلبات. يرجى الانتظار دقيقة ثم المحاولة مرة أخرى.',
    });
  }

  const rawUrl = (req.body as { url: string }).url;
  const validUrl = await validatePublicHttpUrl(rawUrl);
  if (!validUrl) {
    return res.status(400).json({
      error: 'الرابط غير صالح. يرجى إدخال رابط موقع أو فيديو عام يبدأ بـ https://',
    });
  }

  let targetUrl = validUrl.toString();
  const requestStartedAt = Date.now();
  const body = req.body as Record<string, unknown>;
  const phase = parsePhase(body.phase);
  const skipIds = sanitizeIdList(
    body.skipIds ?? body.excludeProviderIds,
    true,
    MAX_SKIP_IDS
  );
  const prioritizeProviderIds = sanitizeIdList(
    body.prioritizeProviderIds,
    true,
    MAX_SKIP_IDS
  );
  const batchOffset = Math.max(0, Math.min(20, Number(body.batchOffset) || 0));
  const batchSize = Math.max(1, Math.min(3, Number(body.batchSize) || 3));

  const detectedPlatform = detectPlatformFromUrl(targetUrl);
  const isTikTok = detectedPlatform === 'tiktok';
  const isYouTube = detectedPlatform === 'youtube';
  const youtubeApiKey = process.env.YOUTUBE_API_KEY?.trim();

  // Normalize & expand short TikTok links (vt/vm/tiktok.com/t/...) before extraction
  let isTikTokPhotoPost = false;
  if (isTikTok) {
    const normalized = await normalizeTikTokUrl(targetUrl);
    if (!normalized.ok && normalized.wasShortUrl) {
      return res.status(422).json(
        formatFailurePayloadForEnv({
          error:
            'تعذر فتح الرابط المختصر من تيك توك. يرجى نسخ الرابط الكامل والمحاولة مرة أخرى.',
          succeededId: null,
          failedIds: [],
          blockedIds: [],
          nextOffset: 0,
          hasMoreInPhase: false,
          phase,
          diagnosticCode: 'short_url_resolve_failed',
          counts: defaultCounts(phase, Date.now() - requestStartedAt),
        })
      );
    }
    targetUrl = normalized.canonicalUrl;
    isTikTokPhotoPost = normalized.isPhotoPost;
  }

  // Official YouTube Data API v3 metadata during primary phase (non-blocking)
  let officialMeta: ExtractedMediaResult | null = null;
  if (phase === 'primary' && isYouTube && youtubeApiKey) {
    const videoId = parseYouTubeVideoId(targetUrl);
    if (!videoId) {
      return res.status(422).json(
        formatFailurePayloadForEnv({
          error: 'لم يتم التعرف على معرّف فيديو يوتيوب في الرابط.',
          succeededId: null,
          failedIds: [],
          blockedIds: [],
          diagnosticCode: 'private_or_unavailable',
          counts: defaultCounts(phase, Date.now() - requestStartedAt),
        })
      );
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
      return res.status(200).json(formatSuccessPayloadForEnv(merged));
    }

    // Return lightweight official preview metadata on primary miss for YouTube
    if (officialMeta) {
      return res.status(200).json(
        formatSuccessPayloadForEnv({
          ...officialMeta,
          succeededId: 'yt-official-meta',
          failedIds: outcome.payload.failedIds,
          blockedIds: outcome.payload.blockedIds,
        })
      );
    }

    // For TikTok failures on final/fallback check, consult oEmbed to distinguish private/deleted posts
    if (
      isTikTok &&
      (phase === 'fallback' ||
        (!outcome.payload.hasMoreInPhase && phase === 'platform'))
    ) {
      const oembed = await fetchTikTokOEmbed(targetUrl);
      if (oembed && !oembed.available) {
        return res.status(422).json(
          formatFailurePayloadForEnv({
            ...outcome.payload,
            error: 'هذا المقطع من تيك توك خاص أو محذوف أو غير متاح للعامة.',
            diagnosticCode: 'private_or_unavailable',
          })
        );
      }
      if (isTikTokPhotoPost && !outcome.payload.deadlineReached) {
        return res.status(422).json(
          formatFailurePayloadForEnv({
            ...outcome.payload,
            diagnosticCode: 'photo_post_unsupported',
          })
        );
      }
    }

    // Server-side opaque diagnostic log (zero URLs or provider names)
    console.info(
      '[extract]',
      JSON.stringify({
        phase: outcome.payload.phase,
        diagnosticCode: outcome.payload.diagnosticCode,
        skippedReason: outcome.payload.skippedReason,
        counts: outcome.payload.counts,
      })
    );

    return res
      .status(422)
      .json(
        formatFailurePayloadForEnv(
          outcome.payload as unknown as Record<string, unknown>
        )
      );
  } catch {
    if (officialMeta) {
      return res.status(200).json(
        formatSuccessPayloadForEnv({
          ...officialMeta,
          succeededId: 'yt-official-meta',
          failedIds: [],
          blockedIds: [],
        })
      );
    }
    return res.status(422).json(
      formatFailurePayloadForEnv({
        error: UNIFIED_EXTRACTION_FAILURE_MESSAGE,
        succeededId: null,
        failedIds: [],
        blockedIds: [],
        nextOffset: batchOffset + batchSize,
        hasMoreInPhase: false,
        phase,
        diagnosticCode: 'no_media_links_parsed',
        counts: {
          ...defaultCounts(phase, Date.now() - requestStartedAt),
          attempted: 1,
          otherFailed: 1,
        },
      })
    );
  }
}
