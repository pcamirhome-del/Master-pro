import { Ytdl, type VideoFormat } from '@distube/ytdl-core';
import * as cheerio from 'cheerio';
import { safeFetch } from './urlGuard.ts';

export type ExtractedMode = 'video' | 'audio' | 'image';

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
}

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function detectPlatform(hostname: string): string {
  const h = hostname.toLowerCase();
  if (h.includes('youtube.com') || h.includes('youtu.be')) return 'youtube';
  if (h.includes('tiktok.com')) return 'tiktok';
  if (h.includes('instagram.com') || h.includes('instagr.am')) return 'instagram';
  if (h.includes('facebook.com') || h.includes('fb.watch') || h.includes('fb.com'))
    return 'facebook';
  if (h.includes('twitter.com') || h.includes('x.com')) return 'twitter';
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

async function probeContentLength(url: string, timeoutMs = 800): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const { response } = await safeFetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': DESKTOP_UA },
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

async function extractYouTube(url: string): Promise<ExtractedMediaResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2800);
  const ytdl = new Ytdl({ lang: 'ar', timeoutMs: 2800 });

  let info;
  try {
    info = await ytdl.getInfo(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }

  const details = info.videoDetails;
  const duration = Number(details.lengthSeconds) || 0;
  const thumbnails = details.thumbnails || [];
  const bestThumb = thumbnails.length
    ? thumbnails[thumbnails.length - 1].url
    : null;

  // Deduplicate by resolution, prioritizing progressive MP4 (hasVideo + hasAudio)
  const videoMap = new Map<string, ExtractedFormat>();
  for (const f of info.formats) {
    if (!f.url || !f.hasVideo) continue;
    const height = f.height || parseInt(f.qualityLabel || '', 10) || 0;
    if (!height) continue;

    const key = `${height}-${f.hasAudio ? 'av' : 'v'}`;
    const size = f.contentLength ? Number(f.contentLength) : null;
    const isMp4 = f.container === 'mp4';

    const existing = videoMap.get(String(height));
    const currentScore =
      (f.hasAudio ? 10000 : 0) + (isMp4 ? 1000 : 0) + (f.fps || 0);
    const existingScore = existing
      ? (existing.hasAudio ? 10000 : 0) +
        (existing.ext === 'mp4' ? 1000 : 0) +
        (existing.fps || 0)
      : -1;

    if (!existing || currentScore > existingScore) {
      videoMap.set(key.startsWith(`${height}-`) ? String(height) : key, {
        id: `yt-${f.itag}`,
        label: `${qualityTagForHeight(height)}${f.hasAudio ? '' : ' (فيديو فقط)'}`,
        height,
        width: f.width || null,
        fps: f.fps || null,
        ext: f.container || 'mp4',
        vcodec: f.codecs || null,
        acodec: f.hasAudio ? f.audioCodec || 'aac' : null,
        tbr: f.bitrate ? Math.round(f.bitrate / 1000) : null,
        filesize: size,
        hasVideo: true,
        hasAudio: Boolean(f.hasAudio),
        isOriginalBest: false,
        directUrl: f.url,
        mode: 'video',
      });
    }
  }

  const sortedVideos = Array.from(videoMap.values()).sort((a, b) => {
    if (a.hasAudio !== b.hasAudio) return a.hasAudio ? -1 : 1;
    return (b.height || 0) - (a.height || 0);
  });

  // Genuine audio streams for M4A/MP3 client-side extraction
  const audioFormats = info.formats
    .filter((f: VideoFormat) => Boolean(f.url) && f.hasAudio && !f.hasVideo)
    .sort((a: VideoFormat, b: VideoFormat) => (b.audioBitrate || 0) - (a.audioBitrate || 0));

  const bestAudio = audioFormats[0];
  const formats: ExtractedFormat[] = [];

  if (sortedVideos.length > 0) {
    const top = sortedVideos[0];
    formats.push({
      ...top,
      id: 'original-best',
      label: `الجودة الأصلية الأعلى (${top.label})`,
      isOriginalBest: true,
    });
    for (const v of sortedVideos) {
      formats.push(v);
    }
  }

  if (bestAudio && bestAudio.url) {
    const audioSize = bestAudio.contentLength
      ? Number(bestAudio.contentLength)
      : null;
    formats.push({
      id: `yt-audio-${bestAudio.itag}`,
      label: `تحميل كملف صوتي MP3 / M4A (${bestAudio.audioBitrate || 128}kbps)`,
      height: null,
      width: null,
      fps: null,
      ext: 'mp3',
      vcodec: null,
      acodec: bestAudio.audioCodec || 'mp4a',
      tbr: bestAudio.audioBitrate || 128,
      filesize: audioSize,
      hasVideo: false,
      hasAudio: true,
      isOriginalBest: false,
      directUrl: bestAudio.url,
      bitrate: bestAudio.audioBitrate || 128,
      mode: 'audio',
    });
  } else if (sortedVideos[0]) {
    formats.push({
      id: 'yt-audio-extract',
      label: 'تحميل كملف صوتي MP3 (استخراج من البث)',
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
      directUrl: sortedVideos[0].directUrl,
      bitrate: 192,
      mode: 'audio',
    });
  }

  if (!formats.length) {
    throw new Error('لم يتم العثور على مسارات قابلة للتحميل لهذا الفيديو.');
  }

  return {
    id: details.id || String(Date.now()),
    title: details.title || 'فيديو يوتيوب',
    thumbnail: bestThumb,
    duration,
    uploader: details.author?.name || 'YouTube',
    webpage_url: details.url || url,
    extractor: 'YouTube',
    mediaType: 'video',
    formats,
  };
}

async function extractTwitterSyndication(
  url: string
): Promise<ExtractedMediaResult | null> {
  const match = /\/status\/(\d+)/.exec(url);
  if (!match) return null;
  const tweetId = match[1];
  const synUrl = `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&lang=ar&token=x`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2400);
  try {
    const { response } = await safeFetch(synUrl, {
      headers: { 'User-Agent': DESKTOP_UA },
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
      const sizePromises = mp4s
        .slice(0, 4)
        .map((v) => probeContentLength(v.url!, 650));
      const sizes = await Promise.all(sizePromises);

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
      const size = await probeContentLength(photoMedia.media_url_https, 700);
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

function unescapeEmbeddedUrl(raw: string): string {
  return raw
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');
}

async function extractHtmlOrDirectMedia(
  url: string,
  platform: string
): Promise<ExtractedMediaResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2700);

  let response: Response;
  let finalUrl: string;
  try {
    const result = await safeFetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': platform === 'tiktok' ? DESKTOP_UA : MOBILE_UA,
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,video/*,image/*,*/*;q=0.8',
        'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8',
      },
      signal: controller.signal,
    });
    response = result.response;
    finalUrl = result.finalUrl;
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(
      `تعذر جلب الصفحة من المصدر (رمز الاستجابة ${response.status}). قد يكون المحتوى خاصاً أو محمياً.`
    );
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const contentLength = Number(response.headers.get('content-length')) || null;

  // Direct video / audio / image URL
  if (
    contentType.startsWith('video/') ||
    contentType.startsWith('audio/') ||
    contentType.startsWith('image/')
  ) {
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

  const html = await response.text();
  const $ = cheerio.load(html);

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

  // TikTok embedded hydration JSON extraction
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
          if (!videoCandidates.length && itemStruct.video?.playAddr) {
            videoCandidates.push({
              url: itemStruct.video.playAddr,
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
        // fallback to OpenGraph below
      }
    }
  }

  // Generic OpenGraph + HTML5 <video> + Facebook/Instagram JSON attributes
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
        height: Number($('meta[property="og:video:height"]').attr('content')) || null,
        size: null,
      });
    } catch {
      // ignore invalid URL
    }
  }

  // Regex extraction for Facebook / Instagram HD & SD embedded URLs
  const hdMatches = [
    ...html.matchAll(/"(?:hd_src|playable_url_quality_hd|browser_native_hd_url)"\s*:\s*"([^"]+)"/g),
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
    ...html.matchAll(/"(?:sd_src|playable_url|browser_native_sd_url|video_url)"\s*:\s*"([^"]+)"/g),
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

  // Deduplicate video URLs
  const seenUrls = new Set<string>();
  const uniqueVideos = videoCandidates.filter((c) => {
    if (!c.url || seenUrls.has(c.url)) return false;
    seenUrls.add(c.url);
    return true;
  });

  if (uniqueVideos.length > 0) {
    // Quick parallel HEAD check for missing file sizes (max 3 URLs, 650ms)
    await Promise.all(
      uniqueVideos.slice(0, 3).map(async (v) => {
        if (!v.size) {
          v.size = await probeContentLength(v.url, 650);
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
        mode: 'video',
      });
    });

    formats.push({
      id: 'extracted-mp3',
      label: 'تحميل كملف صوتي MP3',
      height: null,
      width: null,
      fps: null,
      ext: 'mp3',
      vcodec: null,
      acodec: 'mp3',
      tbr: 192,
      filesize: audioUrl ? await probeContentLength(audioUrl, 600) : null,
      hasVideo: false,
      hasAudio: true,
      isOriginalBest: false,
      directUrl: audioUrl || top.url,
      bitrate: 192,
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

  // Fallback to high-res image if no video stream exists on the page
  if (thumbnail) {
    const absImg = new URL(thumbnail, finalUrl).toString();
    const imgSize = await probeContentLength(absImg, 650);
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
          mode: 'image',
        },
      ],
    };
  }

  throw new Error(
    'لم يتم العثور على فيديو أو صورة قابلة للاستخراج في هذا الرابط. قد يكون المنشور خاصاً أو يتطلب تسجيل الدخول في المنصة.'
  );
}

export async function extractMediaMetadata(
  rawUrl: string
): Promise<ExtractedMediaResult> {
  const headController = new AbortController();
  const headTimer = setTimeout(() => headController.abort(), 1200);
  const { response: headCheck, finalUrl } = await safeFetch(rawUrl, {
    method: 'HEAD',
    headers: { 'User-Agent': DESKTOP_UA },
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
    try {
      return await extractYouTube(finalUrl);
    } catch (ytErr) {
      const msg =
        ytErr instanceof Error ? ytErr.message : 'تعذر استخراج فيديو يوتيوب.';
      throw new Error(
        `تعذر استخراج فيديو يوتيوب (${msg}). تأكد أن الفيديو عام وليس بثاً خاصاً.`
      );
    }
  }

  if (platform === 'twitter') {
    const synResult = await extractTwitterSyndication(finalUrl);
    if (synResult) return synResult;
  }

  return extractHtmlOrDirectMedia(finalUrl, platform);
}
