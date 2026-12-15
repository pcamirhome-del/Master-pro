import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  extractMediaMetadata,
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
    if (!res.ok) {
      return null;
    }
    const payload = (await res.json()) as { items?: YouTubeDataApiItem[] };
    const item = payload.items?.[0];
    if (!item) {
      return null;
    }

    const title = item.snippet?.title?.trim() || 'فيديو يوتيوب';
    const uploader = item.snippet?.channelTitle?.trim() || 'YouTube';
    const thumbnail = pickBestThumbnail(item.snippet?.thumbnails, videoId);
    const duration = parseIso8601Duration(item.contentDetails?.duration);

    return {
      id: videoId,
      title,
      thumbnail,
      duration,
      uploader,
      webpage_url: webpageUrl,
      extractor: 'YouTube Data API v3',
      mediaType: 'video',
      embedUrl: `https://www.youtube.com/embed/${videoId}`,
      metadataOnly: true,
      notice:
        'تم جلب البيانات الرسمية للفيديو عبر YouTube Data API v3 بنجاح، بينما يقيّد يوتيوب سحب روابط البث المباشر (MP4) من خوادم السحابة.',
      formats: [],
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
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

  const targetUrl = validUrl.toString();
  const host = validUrl.hostname.toLowerCase();
  const isYouTube = host.includes('youtube.com') || host.includes('youtu.be');
  const youtubeApiKey = process.env.YOUTUBE_API_KEY?.trim();

  if (isYouTube && youtubeApiKey) {
    const videoId = parseYouTubeVideoId(targetUrl);
    if (!videoId) {
      return res.status(422).json({
        error: 'لم يتم التعرف على معرّف فيديو يوتيوب في الرابط.',
      });
    }

    const officialMeta = await fetchYouTubeOfficialMetadata(
      videoId,
      targetUrl,
      youtubeApiKey
    );

    if (officialMeta) {
      let streamTimeout: ReturnType<typeof setTimeout> | null = null;
      try {
        const streamResult = await Promise.race([
          extractMediaMetadata(targetUrl),
          new Promise<null>((resolve) => {
            streamTimeout = setTimeout(() => resolve(null), 8000);
          }),
        ]);
        if (streamResult && streamResult.formats && streamResult.formats.length > 0) {
          return res.status(200).json({
            ...streamResult,
            title: officialMeta.title,
            thumbnail: officialMeta.thumbnail || streamResult.thumbnail,
            duration: officialMeta.duration || streamResult.duration,
            uploader: officialMeta.uploader || streamResult.uploader,
            embedUrl: officialMeta.embedUrl,
            metadataOnly: false,
            notice: null,
          });
        }
      } catch {
        // Cloud datacenter IPs are commonly restricted by YouTube for raw streams;
        // return official YouTube Data API v3 metadata + embed preview without faking formats.
      } finally {
        if (streamTimeout) clearTimeout(streamTimeout);
      }
      return res.status(200).json(officialMeta);
    }
  }

  try {
    const result = await extractMediaMetadata(targetUrl);
    if (!result.formats || result.formats.length === 0) {
      return res.status(422).json({
        error:
          'لم يتم العثور على جودات فيديو أو صوت متاحة للتحميل لهذا الرابط. قد يكون المحتوى خاصاً أو محمياً.',
      });
    }
    return res.status(200).json(result);
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : 'تعذر استخراج بيانات الوسائط من هذا الرابط.';
    return res.status(422).json({ error: message });
  }
}
