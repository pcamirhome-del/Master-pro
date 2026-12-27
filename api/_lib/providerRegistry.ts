export type RegistryPlatform =
  | 'facebook'
  | 'tiktok'
  | 'twitter'
  | 'instagram'
  | 'pinterest'
  | 'youtube'
  | 'fallback';

export type ProviderStrategy =
  | 'cobalt_api'
  | 'tikwm_api'
  | 'form_ajax'
  | 'html_form'
  | 'loader_api'
  | 'fxtwitter_api'
  | 'pinterest_widget_api'
  | 'socialtap_api'
  | 'cedds_fb_api'
  | 'fbdowns_api'
  | 'drummerduck_ig_api'
  | 'oginstagram_api'
  | 'ig_embed_api'
  | 'nitter_api'
  | 'pinclip_api'
  | 'pintodownload_api'
  | 'invidious_api';

export interface ProviderEntry {
  /** Opaque internal identifier — never expose provider URL or brand name to UI. */
  id: string;
  url: string;
  platforms: RegistryPlatform[];
  /** Measured latency in milliseconds from speed audit. */
  latencyMs: number;
  /** True when endpoint advertises Access-Control-Allow-Origin: * */
  corsAllowAll?: boolean;
  /** True when CORS is strictly limited to self-origin (must NOT be called directly from browser). */
  browserCorsBlocked?: boolean;
  /** Lowest priority / strict ad-redirect filtering. */
  lastResort?: boolean;
  strategy: ProviderStrategy;
  /** Optional known AJAX/form action endpoints for this provider. */
  actionUrls?: string[];
  /** Preferred form field names for submitting target URL. */
  urlFields?: string[];
  /** Optional CSS selectors for hidden token extraction. */
  tokenSelectors?: string[];
}

/**
 * Filtered 52 unique providers ordered by measured response speed (ascending).
 * All banned/failed/Cloudflare-gated legacy providers (fdownloader.net, fdown.net,
 * ssstik.io, twittervid.com, tikmate.app, saveclip.app, indown.io) are strictly excluded.
 */
export const PROVIDER_REGISTRY: ProviderEntry[] = [
  // --- Facebook (10) ---
  {
    id: 'fb-01',
    url: 'https://getmyfb.com/',
    platforms: ['facebook'],
    latencyMs: 244,
    strategy: 'form_ajax',
    actionUrls: ['https://getmyfb.com/process'],
    urlFields: ['id', 'url'],
  },
  {
    id: 'fb-02',
    url: 'https://bitdownloader.io/',
    platforms: ['facebook'],
    latencyMs: 356,
    strategy: 'html_form',
    urlFields: ['video', 'url', 'q'],
  },
  {
    id: 'shared-01',
    url: 'https://www.savethevideo.com/',
    platforms: ['facebook', 'pinterest', 'fallback'],
    latencyMs: 366,
    corsAllowAll: true,
    strategy: 'form_ajax',
    actionUrls: ['https://api.v02.savethevideo.com/tasks'],
    urlFields: ['url'],
  },
  {
    id: 'fb-04',
    url: 'https://snapsave.app/',
    platforms: ['facebook'],
    latencyMs: 400,
    strategy: 'form_ajax',
    actionUrls: ['https://snapsave.app/action.php?lang=ar'],
    urlFields: ['url'],
  },
  {
    id: 'fb-05',
    url: 'https://smallseotools.com/ar/facebook-video-downloader/',
    platforms: ['facebook'],
    latencyMs: 454,
    strategy: 'html_form',
    urlFields: ['url', 'video_url', 'link'],
  },
  {
    id: 'fb-06',
    url: 'https://getfvid.com/',
    platforms: ['facebook'],
    latencyMs: 457,
    strategy: 'form_ajax',
    actionUrls: ['https://getfvid.com/downloader'],
    urlFields: ['url'],
  },
  {
    id: 'fb-07',
    url: 'https://downvideo.net/',
    platforms: ['facebook'],
    latencyMs: 589,
    strategy: 'html_form',
    urlFields: ['URLz', 'url'],
  },
  {
    id: 'shared-02',
    url: 'https://allinonedownloader.com/',
    platforms: ['facebook', 'fallback'],
    latencyMs: 739,
    strategy: 'html_form',
    actionUrls: ['https://allinonedownloader.com/system/action.php'],
    urlFields: ['url'],
    tokenSelectors: ['input[name="token"]'],
  },
  {
    id: 'fb-09',
    url: 'https://fsave.io/',
    platforms: ['facebook'],
    latencyMs: 976,
    strategy: 'form_ajax',
    actionUrls: ['https://fsave.io/action.php?lang=ar'],
    urlFields: ['url'],
  },
  {
    id: 'fb-10',
    url: 'https://www.tubeninja.net/',
    platforms: ['facebook'],
    latencyMs: 1429,
    strategy: 'html_form',
    urlFields: ['url'],
  },

  // --- TikTok (1 dedicated JSON adapter + 9 filtered providers) ---
  {
    id: 'tt-00',
    url: 'https://www.tikwm.com/api/',
    platforms: ['tiktok'],
    latencyMs: 120,
    strategy: 'tikwm_api',
  },
  {
    id: 'tt-01',
    url: 'https://snaptik.app/ar3',
    platforms: ['tiktok'],
    latencyMs: 142,
    strategy: 'form_ajax',
    actionUrls: ['https://snaptik.app/abc2.php'],
    urlFields: ['url', 'id'],
    tokenSelectors: ['input[name="token"]'],
  },
  {
    id: 'tt-02',
    url: 'https://ar.savefrom.net/137UC/download-from-tiktok',
    platforms: ['tiktok'],
    latencyMs: 250,
    strategy: 'html_form',
    urlFields: ['sf_url', 'url'],
  },
  {
    id: 'tt-03',
    url: 'https://musicaldown.com/',
    platforms: ['tiktok'],
    latencyMs: 305,
    strategy: 'form_ajax',
    actionUrls: ['https://musicaldown.com/download'],
    urlFields: ['link', 'url'],
  },
  {
    id: 'tt-04',
    url: 'https://savett.cc/',
    platforms: ['tiktok'],
    latencyMs: 440,
    strategy: 'form_ajax',
    actionUrls: ['https://savett.cc/en1/download'],
    urlFields: ['url'],
    tokenSelectors: ['input[name="csrf_token"]'],
  },
  {
    id: 'tt-05',
    url: 'https://ttdownloader.com/',
    platforms: ['tiktok'],
    latencyMs: 473,
    strategy: 'form_ajax',
    actionUrls: ['https://ttdownloader.com/search/'],
    urlFields: ['url'],
    tokenSelectors: ['input[name="token"]'],
  },
  {
    id: 'tt-06',
    url: 'https://ttsave.app/',
    platforms: ['tiktok'],
    latencyMs: 490,
    browserCorsBlocked: true,
    strategy: 'form_ajax',
    actionUrls: ['https://ttsave.app/download'],
    urlFields: ['query', 'url'],
  },
  {
    id: 'tt-07',
    url: 'https://dlpanda.com/',
    platforms: ['tiktok'],
    latencyMs: 564,
    strategy: 'html_form',
    urlFields: ['url'],
    tokenSelectors: ['input[name="token"]'],
  },
  {
    id: 'tt-08',
    url: 'https://tikdown.org/',
    platforms: ['tiktok'],
    latencyMs: 644,
    strategy: 'form_ajax',
    actionUrls: ['https://tikdown.org/getAjax'],
    urlFields: ['url'],
    tokenSelectors: ['input[name="_token"]', 'meta[name="csrf-token"]'],
  },
  {
    id: 'tt-09',
    url: 'https://lovetik.com/',
    platforms: ['tiktok'],
    latencyMs: 669,
    strategy: 'form_ajax',
    actionUrls: ['https://lovetik.com/api/ajax/search'],
    urlFields: ['query', 'url'],
  },

  // --- Twitter / X (9 — twittervid.com removed) ---
  {
    id: 'tw-01',
    url: 'https://tweeload.com/',
    platforms: ['twitter'],
    latencyMs: 179,
    corsAllowAll: true,
    strategy: 'form_ajax',
    actionUrls: ['https://tweeload.com/info'],
    urlFields: ['url'],
  },
  {
    id: 'tw-02',
    url: 'https://redketchup.io/twitter-downloader',
    platforms: ['twitter'],
    latencyMs: 220,
    strategy: 'html_form',
    urlFields: ['url'],
  },
  {
    id: 'tw-03',
    url: 'https://x2twitter.com/',
    platforms: ['twitter'],
    latencyMs: 324,
    strategy: 'form_ajax',
    actionUrls: ['https://x2twitter.com/api/ajaxSearch'],
    urlFields: ['q', 'url'],
  },
  {
    id: 'tw-04',
    url: 'https://savetwitter.net/',
    platforms: ['twitter'],
    latencyMs: 326,
    strategy: 'form_ajax',
    actionUrls: ['https://savetwitter.net/api/ajaxSearch'],
    urlFields: ['q', 'url'],
  },
  {
    id: 'tw-05',
    url: 'https://ssstwitter.com/',
    platforms: ['twitter'],
    latencyMs: 342,
    strategy: 'form_ajax',
    actionUrls: ['https://ssstwitter.com/en'],
    urlFields: ['id', 'url'],
    tokenSelectors: ['input[name="tt"]'],
  },
  {
    id: 'tw-06',
    url: 'https://twdown.net/',
    platforms: ['twitter'],
    latencyMs: 384,
    strategy: 'form_ajax',
    actionUrls: ['https://twdown.net/download.php'],
    urlFields: ['URL', 'url'],
  },
  {
    id: 'tw-07',
    url: 'https://twitsave.com/',
    platforms: ['twitter'],
    latencyMs: 404,
    strategy: 'form_ajax',
    actionUrls: ['https://twitsave.com/info'],
    urlFields: ['url'],
  },
  {
    id: 'tw-08',
    url: 'https://getmytweet.com/',
    platforms: ['twitter'],
    latencyMs: 666,
    strategy: 'html_form',
    urlFields: ['url'],
  },
  {
    id: 'tw-09',
    url: 'https://twmate.com/',
    platforms: ['twitter'],
    latencyMs: 760,
    strategy: 'form_ajax',
    actionUrls: ['https://twmate.com/en/'],
    urlFields: ['page', 'url'],
  },

  {
    id: 'tw-10',
    url: 'https://api.fxtwitter.com',
    strategy: 'fxtwitter_api',
    platforms: ['twitter'],
    latencyMs: 1238,
    // Public JSON API v2 returning direct twimg MP4 variants for public posts
  },
  {
    id: 'ig-08',
    url: 'https://socialtap.dev',
    strategy: 'socialtap_api',
    platforms: ['instagram'],
    latencyMs: 527,
    // Documented JSON API; keyless quota is small, optional SOCIALTAP_API_KEY raises it
  },
  // --- Instagram (7) ---
  {
    id: 'ig-01',
    url: 'https://fastdl.app/',
    platforms: ['instagram'],
    latencyMs: 281,
    strategy: 'form_ajax',
    actionUrls: ['https://fastdl.app/api/convert'],
    urlFields: ['url'],
  },
  {
    id: 'ig-02',
    url: 'https://sssinstagram.com/',
    platforms: ['instagram'],
    latencyMs: 321,
    strategy: 'form_ajax',
    actionUrls: ['https://sssinstagram.com/api/convert'],
    urlFields: ['url'],
  },
  {
    id: 'ig-03',
    url: 'https://fastvideosave.net/',
    platforms: ['instagram'],
    latencyMs: 356,
    strategy: 'html_form',
    urlFields: ['url'],
  },
  {
    id: 'ig-04',
    url: 'https://downloadgram.org/',
    platforms: ['instagram'],
    latencyMs: 438,
    strategy: 'form_ajax',
    actionUrls: ['https://api.downloadgram.org/media'],
    urlFields: ['url'],
  },
  {
    id: 'ig-05',
    url: 'https://inflact.com/downloader/instagram/video/',
    platforms: ['instagram'],
    latencyMs: 454,
    corsAllowAll: true,
    strategy: 'form_ajax',
    actionUrls: ['https://inflact.com/downloader/api/downloader/profile/'],
    urlFields: ['url'],
  },
  {
    id: 'ig-06',
    url: 'https://igram.world/',
    platforms: ['instagram'],
    latencyMs: 457,
    strategy: 'form_ajax',
    actionUrls: ['https://api.igram.world/api/convert'],
    urlFields: ['url'],
  },
  {
    id: 'ig-07',
    url: 'https://www.storysaver.net/',
    platforms: ['instagram'],
    latencyMs: 510,
    strategy: 'html_form',
    actionUrls: ['https://www.storysaver.net/storyProcesst.php'],
    urlFields: ['text_username', 'url'],
  },

  {
    id: 'pi-10',
    url: 'https://widgets.pinterest.com',
    strategy: 'pinterest_widget_api',
    platforms: ['pinterest'],
    latencyMs: 865,
    // Public widget JSON API returning direct pinimg MP4 for public video pins
  },
  // --- Pinterest (9 exclusive + shared-01 savethevideo.com = 10) ---
  {
    id: 'pi-01',
    url: 'https://klickpin.com/',
    platforms: ['pinterest'],
    latencyMs: 163,
    strategy: 'form_ajax',
    actionUrls: ['https://klickpin.com/download'],
    urlFields: ['url'],
  },
  {
    id: 'pi-02',
    url: 'https://pokopin.com/',
    platforms: ['pinterest'],
    latencyMs: 562,
    strategy: 'html_form',
    urlFields: ['url'],
  },
  {
    id: 'pi-03',
    url: 'https://pindown.io/',
    platforms: ['pinterest'],
    latencyMs: 598,
    strategy: 'form_ajax',
    actionUrls: ['https://pindown.io/en'],
    urlFields: ['url'],
  },
  {
    id: 'pi-04',
    url: 'https://www.expertsphp.com/',
    platforms: ['pinterest'],
    latencyMs: 966,
    strategy: 'form_ajax',
    actionUrls: ['https://www.expertsphp.com/download.php'],
    urlFields: ['url'],
  },
  {
    id: 'pi-05',
    url: 'https://getindevice.com/pinterest-video-downloader/',
    platforms: ['pinterest'],
    latencyMs: 1194,
    strategy: 'html_form',
    urlFields: ['url'],
  },
  {
    id: 'pi-06',
    url: 'https://pinterestvideodownloader.com/',
    platforms: ['pinterest'],
    latencyMs: 1227,
    strategy: 'form_ajax',
    actionUrls: ['https://pinterestvideodownloader.com/download.php'],
    urlFields: ['url'],
  },
  {
    id: 'pi-07',
    url: 'https://ssspin.app/',
    platforms: ['pinterest'],
    latencyMs: 1262,
    strategy: 'html_form',
    urlFields: ['url'],
  },
  {
    id: 'pi-08',
    url: 'https://savepin.app/',
    platforms: ['pinterest'],
    latencyMs: 1334,
    strategy: 'form_ajax',
    actionUrls: ['https://www.savepin.app/download.php'],
    urlFields: ['url'],
  },
  {
    id: 'pi-09',
    url: 'https://pinsave.app/',
    platforms: ['pinterest'],
    latencyMs: 1695,
    strategy: 'html_form',
    urlFields: ['url'],
  },

  {
    id: 'yt-07',
    url: 'https://socialtap.dev',
    strategy: 'socialtap_api',
    platforms: ['youtube'],
    latencyMs: 2411,
    // Documented JSON API; keyless quota is small, optional SOCIALTAP_API_KEY raises it
  },
  // --- YouTube (6) ---
  {
    id: 'shared-03',
    url: 'https://cobalt.tools/',
    platforms: ['facebook', 'tiktok', 'twitter', 'instagram', 'pinterest', 'youtube', 'fallback'],
    latencyMs: 154,
    strategy: 'cobalt_api',
  },
  {
    id: 'yt-02',
    url: 'https://www.clipconverter.cc/',
    platforms: ['youtube'],
    latencyMs: 221,
    strategy: 'html_form',
    urlFields: ['mediaurl', 'url'],
  },
  {
    id: 'yt-03',
    url: 'https://y2meta.is/',
    platforms: ['youtube'],
    latencyMs: 339,
    strategy: 'form_ajax',
    actionUrls: ['https://y2meta.is/api/ajaxSearch'],
    urlFields: ['q', 'url'],
  },
  {
    id: 'yt-04',
    url: 'https://notube.net/',
    platforms: ['youtube'],
    latencyMs: 388,
    strategy: 'form_ajax',
    actionUrls: ['https://s61.notube.net/recover_weight.php'],
    urlFields: ['url'],
  },
  {
    id: 'shared-04',
    url: 'https://en.loader.to/',
    platforms: ['youtube', 'fallback'],
    latencyMs: 426,
    strategy: 'loader_api',
    actionUrls: ['https://p.oceansaver.in/ajax/download.php'],
  },
  {
    id: 'yt-06',
    url: 'https://yt-to-mp3.sc/',
    platforms: ['youtube'],
    latencyMs: 711,
    lastResort: true,
    strategy: 'html_form',
    urlFields: ['url'],
  },

  // --- Proven external fallbacks added in v2.6.0 (tested 2026-12-27) ---
  { id: 'fb-11', url: 'https://cedds-api.duckdns.org/', platforms: ['facebook'], latencyMs: 1200, strategy: 'cedds_fb_api' },
  { id: 'fb-12', url: 'https://fbdowns.com/', platforms: ['facebook'], latencyMs: 800, strategy: 'fbdowns_api' },
  { id: 'ig-09', url: 'https://download-instagram-video.drummerduck.com/', platforms: ['instagram'], latencyMs: 1000, strategy: 'drummerduck_ig_api' },
  { id: 'ig-10', url: 'https://www.oginstagram.com/', platforms: ['instagram'], latencyMs: 500, strategy: 'oginstagram_api' },
  { id: 'ig-11', url: 'https://www.instagram.com/', platforms: ['instagram'], latencyMs: 1000, strategy: 'ig_embed_api' },
  { id: 'tw-11', url: 'https://xcopy.uk/', platforms: ['twitter'], latencyMs: 1500, strategy: 'nitter_api' },
  { id: 'pi-11', url: 'https://pinclip.app/', platforms: ['pinterest'], latencyMs: 1500, strategy: 'pinclip_api' },
  { id: 'pi-12', url: 'https://pintodownload.com/', platforms: ['pinterest'], latencyMs: 2200, strategy: 'pintodownload_api' },
  { id: 'yt-08', url: 'https://api.invidious.io/', platforms: ['youtube'], latencyMs: 1800, strategy: 'invidious_api' },

  // --- Fallback-only (2 unique + 4 shared above = 6 total) ---
  {
    id: 'fbk-01',
    url: 'https://www.socialdownloader.space/ar',
    platforms: ['fallback'],
    latencyMs: 255,
    strategy: 'html_form',
    urlFields: ['url', 'link', 'q'],
  },
  {
    id: 'fbk-02',
    url: 'https://trendaak.com/tools/video-downloader',
    platforms: ['fallback'],
    latencyMs: 265,
    strategy: 'html_form',
    urlFields: ['url', 'link', 'video_url'],
  },
];

export function getProvidersForPlatform(
  platform: Exclude<RegistryPlatform, 'fallback'>,
  excludeIds: Set<string>
): ProviderEntry[] {
  return PROVIDER_REGISTRY.filter(
    (entry) =>
      entry.platforms.includes(platform) && !excludeIds.has(entry.id)
  ).sort((a, b) => {
    if (Boolean(a.lastResort) !== Boolean(b.lastResort)) {
      return a.lastResort ? 1 : -1;
    }
    return a.latencyMs - b.latencyMs;
  });
}

export function getFallbackProviders(excludeIds: Set<string>): ProviderEntry[] {
  return PROVIDER_REGISTRY.filter(
    (entry) =>
      entry.platforms.includes('fallback') && !excludeIds.has(entry.id)
  ).sort((a, b) => a.latencyMs - b.latencyMs);
}
