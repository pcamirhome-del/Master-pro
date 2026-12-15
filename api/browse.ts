import type { VercelRequest, VercelResponse } from '@vercel/node';
import * as cheerio from 'cheerio';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { safeFetch, validatePublicHttpUrl } from './_lib/urlGuard.ts';

const INJECTED_OVERLAY_SCRIPT = `
<script>
(function() {
  if (window.__MEDIASAFE_INJECTED__) return;
  window.__MEDIASAFE_INJECTED__ = true;
  var REAL_URL = window.__MEDIASAFE_REAL_URL__ || location.href;

  try {
    window.parent.postMessage({ type: 'MEDIASAFE_NAVIGATE', url: REAL_URL }, '*');
  } catch (e) {}

  var style = document.createElement('style');
  style.textContent =
    '.ms-dl-wrap{position:absolute!important;top:10px!important;right:10px!important;z-index:2147483640!important;direction:rtl!important;font-family:system-ui,-apple-system,sans-serif!important;}' +
    '.ms-dl-btn{background:rgba(11,17,32,0.9)!important;color:#38bdf8!important;border:1px solid rgba(56,189,248,0.55)!important;border-radius:10px!important;padding:6px 12px!important;font-size:13px!important;font-weight:700!important;cursor:pointer!important;backdrop-filter:blur(10px)!important;min-height:36px!important;display:inline-flex!important;align-items:center!important;gap:6px!important;}' +
    '.ms-dl-menu{position:absolute!important;top:42px!important;right:0!important;min-width:220px!important;max-width:280px!important;background:rgba(11,17,32,0.96)!important;color:#f8fafc!important;border:1px solid rgba(56,189,248,0.45)!important;border-radius:12px!important;padding:6px!important;box-shadow:0 12px 30px rgba(0,0,0,0.6)!important;}' +
    '.ms-dl-item{display:flex!important;justify-content:space-between!important;align-items:center!important;width:100%!important;background:transparent!important;border:none!important;color:#e2e8f0!important;padding:8px 10px!important;font-size:12px!important;border-radius:8px!important;cursor:pointer!important;text-align:right!important;gap:8px!important;}' +
    '.ms-dl-item:hover{background:rgba(56,189,248,0.18)!important;color:#fff!important;}';
  document.head.appendChild(style);

  function formatSize(bytes) {
    if (!bytes) return '';
    var mb = bytes / (1024 * 1024);
    return mb >= 1 ? mb.toFixed(1) + ' MB' : Math.round(bytes / 1024) + ' KB';
  }

  function unwrapBrowseUrl(src) {
    if (!src) return REAL_URL;
    try {
      var u = new URL(src, location.href);
      if (u.pathname === '/api/browse') {
        return u.searchParams.get('url') || REAL_URL;
      }
      if (src.startsWith('blob:')) return REAL_URL;
      return u.toString();
    } catch {
      return REAL_URL;
    }
  }

  function attachOverlay(el, kind) {
    if (el.dataset.msAttached) return;
    var rect = el.getBoundingClientRect();
    if (kind === 'image' && (el.naturalWidth < 160 || el.naturalHeight < 160) && (rect.width < 160 || rect.height < 160)) {
      return;
    }
    el.dataset.msAttached = '1';

    var parent = el.parentElement;
    if (!parent) return;
    if (window.getComputedStyle(parent).position === 'static') {
      parent.style.position = 'relative';
    }

    var wrap = document.createElement('div');
    wrap.className = 'ms-dl-wrap';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ms-dl-btn';
    btn.textContent = 'تحميل ⬇️';
    wrap.appendChild(btn);

    var menu = null;

    btn.addEventListener('click', async function(ev) {
      ev.preventDefault();
      ev.stopPropagation();

      if (menu) {
        menu.remove();
        menu = null;
        return;
      }

      menu = document.createElement('div');
      menu.className = 'ms-dl-menu';

      if (kind === 'image') {
        var imgUrl = unwrapBrowseUrl(el.currentSrc || el.src);
        var dims = (el.naturalWidth || Math.round(rect.width)) + '×' + (el.naturalHeight || Math.round(rect.height));
        var item = document.createElement('button');
        item.type = 'button';
        item.className = 'ms-dl-item';
        var labelSpan = document.createElement('span');
        labelSpan.textContent = 'تحميل الصورة الأصلية';
        var dimSpan = document.createElement('span');
        dimSpan.textContent = dims;
        item.appendChild(labelSpan);
        item.appendChild(dimSpan);
        item.onclick = function(e) {
          e.preventDefault();
          e.stopPropagation();
          window.parent.postMessage({
            type: 'MEDIASAFE_START_DOWNLOAD',
            payload: {
              url: imgUrl,
              directUrl: imgUrl,
              title: el.alt || ('صورة ' + dims),
              qualityLabel: dims,
              mode: 'image',
              mediaType: 'image',
              thumbnail: imgUrl,
              duration: 0,
              filesize: null,
              ext: 'jpg'
            }
          }, '*');
          menu.remove();
          menu = null;
        };
        menu.appendChild(item);
        wrap.appendChild(menu);
        return;
      }

      var loadingMsg = document.createElement('div');
      loadingMsg.style.cssText = 'padding:8px;font-size:12px;color:#38bdf8;';
      loadingMsg.textContent = 'جاري استخراج الجودات الحقيقية...';
      menu.appendChild(loadingMsg);
      wrap.appendChild(menu);

      var targetUrl = REAL_URL;
      var rawSrc = el.currentSrc || el.src || (el.querySelector('source') && el.querySelector('source').src);
      if (rawSrc && !rawSrc.startsWith('blob:')) {
        var unwrapped = unwrapBrowseUrl(rawSrc);
        if (/\\.(mp4|webm)(\\?|$)/i.test(unwrapped)) {
          targetUrl = unwrapped;
        }
      }

      try {
        var resp = await fetch('/api/extract', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: targetUrl })
        });
        var data = await resp.json();
        if (!resp.ok || !data.formats || !data.formats.length) {
          throw new Error(data.error || 'تعذر استخراج الجودات');
        }
        menu.textContent = '';
        data.formats.slice(0, 7).forEach(function(fmt) {
          var row = document.createElement('button');
          row.type = 'button';
          row.className = 'ms-dl-item';
          var left = document.createElement('span');
          left.textContent = fmt.label;
          var right = document.createElement('span');
          right.style.cssText = 'font-size:11px;color:#94a3b8;direction:ltr;';
          right.textContent = [fmt.ext ? fmt.ext.toUpperCase() : '', formatSize(fmt.filesize)].filter(Boolean).join(' · ');
          row.appendChild(left);
          row.appendChild(right);
          row.onclick = function(e) {
            e.preventDefault();
            e.stopPropagation();
            window.parent.postMessage({
              type: 'MEDIASAFE_START_DOWNLOAD',
              payload: {
                url: data.webpage_url || targetUrl,
                directUrl: fmt.directUrl,
                bitrate: fmt.bitrate ? String(fmt.bitrate) : '192',
                title: data.title || document.title || 'فيديو',
                qualityLabel: fmt.label,
                mode: fmt.mode,
                mediaType: fmt.mode,
                thumbnail: data.thumbnail || null,
                duration: data.duration || 0,
                filesize: fmt.filesize || null,
                ext: fmt.ext || 'mp4'
              }
            }, '*');
            menu.remove();
            menu = null;
          };
          menu.appendChild(row);
        });
      } catch (err) {
        menu.textContent = '';
        var errDiv = document.createElement('div');
        errDiv.style.cssText = 'padding:8px;font-size:12px;color:#fda4af;';
        errDiv.textContent = (err && err.message) ? err.message : 'تعذر جلب الجودات';
        menu.appendChild(errDiv);
      }
    });

    document.addEventListener('click', function(ev) {
      if (menu && !wrap.contains(ev.target)) {
        menu.remove();
        menu = null;
      }
    });

    parent.appendChild(wrap);
  }

  function scanMedia() {
    document.querySelectorAll('video').forEach(function(v) { attachOverlay(v, 'video'); });
    document.querySelectorAll('img').forEach(function(img) {
      if (img.complete) attachOverlay(img, 'image');
      else img.addEventListener('load', function() { attachOverlay(img, 'image'); }, { once: true });
    });
  }

  scanMedia();
  new MutationObserver(scanMedia).observe(document.documentElement, { childList: true, subtree: true });
})();
</script>
`;

function toBrowseHref(raw: string | undefined, baseUrl: string, asset = false): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('javascript:') ||
    trimmed.startsWith('#')
  ) {
    return trimmed.startsWith('javascript:') ? '#' : raw;
  }
  try {
    const abs = new URL(trimmed, baseUrl).toString();
    return `/api/browse?url=${encodeURIComponent(abs)}${asset ? '&asset=1' : ''}`;
  } catch {
    return raw;
  }
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
) {
  const rawUrl = Array.isArray(req.query.url)
    ? req.query.url[0]
    : req.query.url;
  const isAsset = req.query.asset === '1';

  const validUrl = await validatePublicHttpUrl(rawUrl);
  if (!validUrl) {
    return res
      .status(400)
      .send(
        '<html dir="rtl" lang="ar"><body style="background:#0B1120;color:#fff;font-family:sans-serif;padding:24px;">الرابط غير صالح أو غير مسموح به.</body></html>'
      );
  }

  const controller = new AbortController();
  const headerTimer = setTimeout(() => controller.abort(), 8000);
  res.on('close', () => {
    clearTimeout(headerTimer);
    if (!res.writableEnded) {
      controller.abort();
    }
  });

  try {
    const headers: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      Accept: isAsset
        ? '*/*'
        : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8',
    };
    if (req.headers.range) {
      headers['Range'] = String(req.headers.range);
    }

    const fetchInit: RequestInit = {
      method: req.method === 'POST' ? 'POST' : 'GET',
      headers,
      signal: controller.signal,
    };
    if (req.method === 'POST' && req.body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      fetchInit.body = new URLSearchParams(
        req.body as Record<string, string>
      ).toString();
    }

    let upstream: Response;
    let finalUrl: string;
    try {
      const result = await safeFetch(validUrl.toString(), fetchInit);
      upstream = result.response;
      finalUrl = result.finalUrl;
    } finally {
      clearTimeout(headerTimer);
    }

    const contentType = (
      upstream.headers.get('content-type') || ''
    ).toLowerCase();

    if (isAsset || !contentType.includes('text/html')) {
      res.status(upstream.status);
      for (const h of [
        'content-type',
        'content-length',
        'content-range',
        'accept-ranges',
      ]) {
        const v = upstream.headers.get(h);
        if (v) res.setHeader(h, v);
      }
      if (!upstream.body) return res.end();
      const nodeStream = Readable.fromWeb(
        upstream.body as Parameters<typeof Readable.fromWeb>[0]
      );
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      res.on('close', () => {
        if (!res.writableEnded) nodeStream.destroy();
      });
      try {
        await pipeline(nodeStream, res);
      } catch {
        if (!res.writableEnded) res.end();
      }
      return;
    }

    const html = await upstream.text();
    const $ = cheerio.load(html);

    $('meta[http-equiv="Content-Security-Policy"]').remove();
    $('meta[http-equiv="X-Frame-Options"]').remove();

    $('a[href]').each((_, el) => {
      const href = $(el).attr('href');
      $(el).attr('href', toBrowseHref(href, finalUrl, false));
      $(el).removeAttr('target');
    });

    $('form[action]').each((_, el) => {
      const action = $(el).attr('action') || finalUrl;
      try {
        const abs = new URL(action, finalUrl).toString();
        $(el).attr('action', `/api/browse?url=${encodeURIComponent(abs)}`);
      } catch {
        // leave untouched if invalid
      }
    });

    $('img[src], video[src], source[src], audio[src], link[href], script[src]').each(
      (_, el) => {
        const attr = el.tagName === 'link' ? 'href' : 'src';
        const val = $(el).attr(attr);
        if (val) $(el).attr(attr, toBrowseHref(val, finalUrl, true));
      }
    );

    $('video[poster]').each((_, el) => {
      const poster = $(el).attr('poster');
      if (poster) $(el).attr('poster', toBrowseHref(poster, finalUrl, true));
    });

    const realUrlBootstrap = `<script>window.__MEDIASAFE_REAL_URL__ = ${JSON.stringify(
      finalUrl
    )};</script>`;

    if ($('head').length) {
      $('head').prepend(realUrlBootstrap);
    } else {
      $.root().prepend(realUrlBootstrap);
    }

    if ($('body').length) {
      $('body').append(INJECTED_OVERLAY_SCRIPT);
    } else {
      $.root().append(INJECTED_OVERLAY_SCRIPT);
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send($.html());
  } catch {
    return res.status(502).send(`
      <html dir="rtl" lang="ar">
        <body style="background:#0B1120;color:#e2e8f0;font-family:system-ui,sans-serif;padding:32px;text-align:center;">
          <h2 style="color:#38bdf8;">تعذر تحميل الصفحة داخل المتصفح الداخلي</h2>
          <p style="color:#94a3b8;">قد تمنع هذه المنصة العرض داخل إطار مدمج. انسخ الرابط واستخدم تبويب "تحميل" مباشرة.</p>
        </body>
      </html>
    `);
  }
}
