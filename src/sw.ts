interface WbManifestEntry {
  url: string;
  revision: string | null;
}

interface SwRegistrationLike {
  active: unknown;
}

interface SwClientsLike {
  claim(): Promise<void>;
}

interface SwExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface SwFetchEvent extends SwExtendableEvent {
  request: Request;
  respondWith(response: Promise<Response> | Response): void;
}

interface SwMessageEvent extends SwExtendableEvent {
  data: { type?: string } | null;
}

interface SwScopeLike {
  __WB_MANIFEST: Array<WbManifestEntry | string>;
  location: Location;
  registration: SwRegistrationLike;
  clients: SwClientsLike;
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install', listener: (event: SwExtendableEvent) => void): void;
  addEventListener(type: 'activate', listener: (event: SwExtendableEvent) => void): void;
  addEventListener(type: 'fetch', listener: (event: SwFetchEvent) => void): void;
  addEventListener(type: 'message', listener: (event: SwMessageEvent) => void): void;
}

const sw = self as unknown as SwScopeLike;

// @ts-expect-error injected verbatim by vite-plugin-pwa injectManifest
const RAW_MANIFEST: Array<WbManifestEntry | string> = self.__WB_MANIFEST || [];
const PRECACHE_URLS = Array.from(
  new Set(
    RAW_MANIFEST.map((entry) => {
      const raw = typeof entry === 'string' ? entry : entry.url;
      return raw.startsWith('/') ? raw : `/${raw}`;
    })
  )
);

function computeManifestHash(items: Array<WbManifestEntry | string>): string {
  const signature = items
    .map((e) => (typeof e === 'string' ? e : `${e.url}:${e.revision || ''}`))
    .join('|');
  let hash = 5381;
  for (let i = 0; i < signature.length; i++) {
    hash = ((hash << 5) + hash) ^ signature.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}

const APP_CACHE_PREFIX = 'mediasafe-app-';
const RUNTIME_CACHE_PREFIX = 'mediasafe-runtime-';
const CURRENT_APP_CACHE = `${APP_CACHE_PREFIX}${computeManifestHash(RAW_MANIFEST)}`;
const CURRENT_RUNTIME_CACHE = `${RUNTIME_CACHE_PREFIX}${computeManifestHash(RAW_MANIFEST)}`;
const FFMPEG_CACHE = 'mediasafe-ffmpeg-v1';
const THUMBNAILS_CACHE = 'mediasafe-thumbnails-v1';
const FONTS_CACHE = 'mediasafe-fonts-v1';
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024; // 2 MB cap per cached image thumbnail

const FONT_HOST_RE = /^(?:fonts\.googleapis\.com|fonts\.gstatic\.com)$/i;
const FFMPEG_CDN_HOST_RE = /^(?:cdn\.jsdelivr\.net|unpkg\.com)$/i;
const VIDEO_OR_AUDIO_EXT_RE = /\.(?:mp4|webm|m4a|mp3|ogg|mov|m3u8|mpd|ts)(?:$|\?)/i;

sw.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CURRENT_APP_CACHE);
      await Promise.all(
        PRECACHE_URLS.map(async (url) => {
          try {
            const req = new Request(url, { cache: 'reload' });
            const res = await fetch(req);
            if (res.ok) {
              await cache.put(url, res);
            }
          } catch {
            // Skip individual optional precache misses without failing install
          }
        })
      );

      // Only activate immediately on first-ever install.
      // On updates, remain waiting until user clicks "يوجد تحديث".
      if (!sw.registration.active) {
        await sw.skipWaiting();
      }
    })()
  );
});

sw.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    event.waitUntil(sw.skipWaiting());
  }
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(
            (key) =>
              (key.startsWith(APP_CACHE_PREFIX) && key !== CURRENT_APP_CACHE) ||
              (key.startsWith(RUNTIME_CACHE_PREFIX) && key !== CURRENT_RUNTIME_CACHE) ||
              key.startsWith('workbox-precache-')
          )
          .map((key) => caches.delete(key))
      );
      await sw.clients.claim();
    })()
  );
});

async function cacheFirst(
  request: Request,
  cacheName: string,
  options?: {
    cacheKeyOverride?: string;
    requireImageContentType?: boolean;
    maxBytes?: number;
  }
): Promise<Response> {
  const key = options?.cacheKeyOverride || request;
  try {
    const cache = await caches.open(cacheName);
    const cached = await cache.match(key);
    if (cached) {
      return cached;
    }
    const networkRes = await fetch(request);
    if (networkRes && networkRes.status === 200) {
      const ct = (networkRes.headers.get('content-type') || '').toLowerCase();
      const cl = Number(networkRes.headers.get('content-length')) || 0;
      const passesType = !options?.requireImageContentType || ct.startsWith('image/');
      const passesSize = !options?.maxBytes || cl <= options.maxBytes;
      if (passesType && passesSize) {
        cache.put(key, networkRes.clone()).catch(() => {
          // Ignore quota errors silently
        });
      }
    }
    return networkRes;
  } catch {
    return fetch(request);
  }
}

sw.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // Never cache /api/* responses
  if (url.origin === sw.location.origin && url.pathname.startsWith('/api/')) {
    return;
  }

  // Never cache external video/audio media streams or Range requests
  if (req.headers.has('range')) return;
  if (req.destination === 'video' || req.destination === 'audio') return;
  if (url.origin !== sw.location.origin && VIDEO_OR_AUDIO_EXT_RE.test(url.pathname)) {
    return;
  }

  // Navigation requests: Network-first, offline fallback to cached /index.html
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(req);
          if (fresh && fresh.status === 200) {
            const cache = await caches.open(CURRENT_APP_CACHE);
            cache.put('/index.html', fresh.clone()).catch(() => {});
          }
          return fresh;
        } catch {
          const cache = await caches.open(CURRENT_APP_CACHE);
          return (
            (await cache.match('/index.html')) ||
            (await cache.match('/')) ||
            new Response('غير متصل بالإنترنت', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            })
          );
        }
      })()
    );
    return;
  }

  // Cache-First for FFmpeg WASM core loaded from pinned external CDN after first use
  if (
    url.protocol === 'https:' &&
    FFMPEG_CDN_HOST_RE.test(url.hostname) &&
    url.pathname.includes('@ffmpeg/core@0.12.10/')
  ) {
    event.respondWith(cacheFirst(req, FFMPEG_CACHE));
    return;
  }

  // Cache-First for Google Fonts
  if (url.protocol === 'https:' && FONT_HOST_RE.test(url.hostname)) {
    event.respondWith(cacheFirst(req, FONTS_CACHE));
    return;
  }

  // Runtime Cache-First strictly for external HTTPS IMAGE thumbnails (never videos/audio)
  if (url.origin !== sw.location.origin && url.protocol === 'https:' && req.destination === 'image') {
    event.respondWith(
      cacheFirst(req, THUMBNAILS_CACHE, {
        requireImageContentType: true,
        maxBytes: MAX_THUMBNAIL_BYTES,
      })
    );
    return;
  }

  // Same-origin static assets (lazy tabs/modals runtime-cached on demand in CURRENT_RUNTIME_CACHE)
  if (
    url.origin === sw.location.origin &&
    !url.pathname.endsWith('/sw.js') &&
    !url.pathname.endsWith('/manifest.json') &&
    !url.pathname.endsWith('/manifest.webmanifest')
  ) {
    const isStaticAsset =
      url.pathname.startsWith('/assets/') ||
      /\.(?:js|mjs|css|svg|png|jpg|jpeg|webp|ico|woff|woff2)$/i.test(
        url.pathname
      );
    if (isStaticAsset) {
      const targetCache = PRECACHE_URLS.includes(url.pathname)
        ? CURRENT_APP_CACHE
        : CURRENT_RUNTIME_CACHE;
      event.respondWith(
        cacheFirst(req, targetCache, { cacheKeyOverride: url.pathname })
      );
    }
  }
});
