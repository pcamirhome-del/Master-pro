import assert from 'node:assert/strict';
import {
  classifyBlockReason,
  detectPlatformFromUrl,
  probeRemoteIsMedia,
  probeSingleProvider,
  runOrchestratedExtraction,
} from '../api/_lib/orchestrator.ts';
import {
  isExactHostOrSubdomain,
  readResponseTextLimited,
  safeFetch,
  validatePublicHttpUrl,
  validatePublicHttpsUrl,
} from '../api/_lib/urlGuard.ts';
import {
  MAX_SKIP_IDS,
  enforceSameOriginCors,
  getTrustedClientIp,
  sanitizeHttpsUrlOrNull,
  sanitizeMediaResultForClient,
} from '../api/_lib/httpSecurity.ts';
import extractHandler, { sanitizeIdList } from '../api/extract.ts';
import {
  BLOCKED_COOLDOWN_MS,
  CIRCUIT_STORAGE_KEY,
  TRANSIENT_COOLDOWN_MS,
  getSkipIds,
  loadCircuitMap,
  recordOutcome,
  resetPlatformCircuit,
} from '../src/services/orchestrator.ts';
import {
  isSafeHttpsUrl,
  isSafeYouTubeEmbedUrl,
  sanitizeFilename,
} from '../src/utils/formatters.ts';

function setupMockWindowStorage() {
  const store = new Map<string, string>();
  let indexedDbTouched = false;
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
  const indexedDB = {
    open: () => {
      indexedDbTouched = true;
      throw new Error('indexedDB must never be touched by circuit breaker');
    },
    deleteDatabase: () => {
      indexedDbTouched = true;
      throw new Error('indexedDB must never be deleted by circuit breaker');
    },
  };
  (globalThis as Record<string, unknown>).window = { localStorage, indexedDB };
  return { store, wasIndexedDbTouched: () => indexedDbTouched };
}

async function runTests() {
  const results: Array<{ name: string; pass: boolean; detail: string }> = [];

  async function test(name: string, fn: () => Promise<string> | string) {
    try {
      const detail = await fn();
      results.push({ name, pass: true, detail });
      console.log(`PASS: ${name} -> ${detail}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ name, pass: false, detail: msg });
      console.error(`FAIL: ${name} -> ${msg}`);
    }
  }

  // Test 1: 503, generic "access denied", JSON parse, empty URLs, failed HEAD, timeout do NOT enter blockedIds
  await test('Test 1: Non-block failures excluded from blockedIds', async () => {
    assert.equal(classifyBlockReason(503, 'Service Unavailable'), null);
    assert.equal(classifyBlockReason(500, 'access denied by upstream app'), null);
    assert.equal(classifyBlockReason(200, '{"error":"access denied"}'), null);
    assert.equal(classifyBlockReason(200, '{invalid json'), null);
    assert.equal(classifyBlockReason(200, ''), null);

    const origFetch = globalThis.fetch;
    try {
      // Simulate HEAD returning 405 Method Not Allowed and AbortError timeout
      globalThis.fetch = (async () =>
        new Response('', { status: 405 })) as typeof fetch;
      const head405 = await probeRemoteIsMedia('https://example.com/v.mp4');
      assert.equal(head405, 'unknown');

      globalThis.fetch = (async () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }) as typeof fetch;
      const headTimeout = await probeRemoteIsMedia('https://example.com/v.mp4');
      assert.equal(headTimeout, 'unknown');

      // Run orchestrated platform batch where all 3 mocked providers fail with 503 / bad JSON / AbortError
      let call = 0;
      globalThis.fetch = (async () => {
        call += 1;
        if (call % 3 === 1) {
          return new Response('Service Unavailable', { status: 503 });
        }
        if (call % 3 === 2) {
          return new Response('{broken json', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const e = new Error('timeout');
        e.name = 'AbortError';
        throw e;
      }) as typeof fetch;

      const out = await runOrchestratedExtraction(
        'https://www.tiktok.com/@test/video/7000000000000000001',
        { phase: 'platform', batchOffset: 1, batchSize: 3 }
      );
      assert.equal(out.ok, false);
      assert.deepEqual(out.payload.blockedIds, []);
      assert.equal(out.payload.failedIds.length, 3);
      const c = out.payload.counts!;
      assert.equal(c.total, c.skippedByClient + c.attempted + c.notYetAttempted);
      assert.equal(
        c.attempted,
        c.succeeded + c.http403 + c.http429 + c.challenge + c.parseFailed + c.timeout + c.otherFailed + c.cancelled
      );
      assert.equal(c.http403 + c.http429 + c.challenge, 0);
      return `blockedIds=[], failedIds=${out.payload.failedIds.length}, counts=${JSON.stringify(c)}`;
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // Test 2: ONLY 403, 429, and explicit challenge pages enter blockedIds
  await test('Test 2: Explicit 403/429/challenge classified as blockedIds', async () => {
    assert.equal(classifyBlockReason(403, 'Forbidden'), 'http403');
    assert.equal(classifyBlockReason(429, 'Too Many Requests'), 'http429');
    assert.equal(classifyBlockReason(200, '<html>Just a moment... cf-chl-123</html>'), 'challenge');
    assert.equal(classifyBlockReason(200, '<div class="g-recaptcha"></div>'), 'challenge');

    const origFetch = globalThis.fetch;
    try {
      let i = 0;
      globalThis.fetch = (async () => {
        i += 1;
        if (i === 1) return new Response('Forbidden', { status: 403 });
        if (i === 2) return new Response('Rate limited', { status: 429 });
        return new Response('<html>Just a moment... cf-chl-widget</html>', { status: 200 });
      }) as typeof fetch;

      const out = await runOrchestratedExtraction(
        'https://www.tiktok.com/@test/video/7000000000000000002',
        { phase: 'platform', batchOffset: 1, batchSize: 3 }
      );
      assert.equal(out.ok, false);
      assert.equal(out.payload.blockedIds.length, 3);
      assert.deepEqual(out.payload.failedIds, []);
      const c = out.payload.counts!;
      assert.equal(c.http403 + c.http429 + c.challenge, 3);
      assert.equal(c.attempted, 3);
      return `blockedIds=${out.payload.blockedIds.length}, http403=${c.http403}, http429=${c.http429}, challenge=${c.challenge}`;
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // Test 3: all_providers_blocked must NOT appear before all batches are tried
  await test('Test 3: No premature all_providers_blocked when hasMoreInPhase=true', async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response('Forbidden', { status: 403 })) as typeof fetch;
      const out = await runOrchestratedExtraction(
        'https://www.tiktok.com/@test/video/7000000000000000003',
        { phase: 'platform', batchOffset: 1, batchSize: 3 }
      );
      assert.equal(out.ok, false);
      assert.equal(out.payload.hasMoreInPhase, true);
      assert.notEqual(out.payload.diagnosticCode, 'all_providers_blocked');
      return `hasMoreInPhase=${out.payload.hasMoreInPhase}, diagnosticCode=${out.payload.diagnosticCode}, notYetAttempted=${out.payload.counts?.notYetAttempted}`;
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // Test 4: Legacy cooldown > 5m expires on loadCircuitMap (and 45m lock clamped to <= 5m)
  await test('Test 4: Expired & legacy 45m cooldowns handled cleanly', () => {
    const { store } = setupMockWindowStorage();
    const now = Date.now();
    // Expired 6 minutes ago
    store.set(
      CIRCUIT_STORAGE_KEY,
      JSON.stringify({
        'fb-01': {
          state: 'open',
          failures: 3,
          successes: 0,
          cooldownUntil: now - 60_000,
          avgLatencyMs: 0,
          reason: 'blocked',
        },
        'fb-02': {
          state: 'open',
          failures: 2,
          successes: 0,
          // Legacy 45-minute lock
          cooldownUntil: now + 45 * 60 * 1000,
          avgLatencyMs: 0,
          reason: 'blocked',
        },
      })
    );

    const map = loadCircuitMap();
    assert.equal(map['fb-01'].state, 'half-open');
    assert.ok(map['fb-02'].cooldownUntil <= now + BLOCKED_COOLDOWN_MS + 1000);
    const skips = getSkipIds(map);
    assert.ok(!skips.includes('fb-01'), 'expired fb-01 must not be skipped');
    assert.ok(skips.includes('fb-02'), 'active clamped fb-02 remains skipped for max 5m');

    // Also verify transient failure cooldown is 1 minute
    recordOutcome(map, { failedIds: ['tt-01', 'tt-02'] });
    recordOutcome(map, { failedIds: ['tt-01'] });
    assert.equal(map['tt-01'].state, 'open');
    assert.ok(map['tt-01'].cooldownUntil <= Date.now() + TRANSIENT_COOLDOWN_MS + 1000);
    return `fb-01=${map['fb-01'].state}, fb-02 clamped<=5m, tt-01 transient<=1m, skips=${JSON.stringify(skips)}`;
  });

  // Test 5: resetPlatformCircuit clears ONLY current platform cooldown and never touches IndexedDB
  await test('Test 5: resetPlatformCircuit clears target platform only, zero IndexedDB touch', () => {
    const { store, wasIndexedDbTouched } = setupMockWindowStorage();
    const future = Date.now() + 4 * 60 * 1000;
    store.set(
      CIRCUIT_STORAGE_KEY,
      JSON.stringify({
        'fb-01': { state: 'open', failures: 2, successes: 0, cooldownUntil: future, avgLatencyMs: 0, reason: 'blocked' },
        'tt-01': { state: 'open', failures: 2, successes: 0, cooldownUntil: future, avgLatencyMs: 0, reason: 'blocked' },
        'shared-01': { state: 'open', failures: 2, successes: 0, cooldownUntil: future, avgLatencyMs: 0, reason: 'blocked' },
        'fbk-01': { state: 'open', failures: 2, successes: 0, cooldownUntil: future, avgLatencyMs: 0, reason: 'blocked' },
      })
    );

    resetPlatformCircuit('https://www.facebook.com/watch/?v=123');
    const after = loadCircuitMap();
    assert.equal(after['fb-01'], undefined);
    assert.equal(after['shared-01'], undefined);
    assert.equal(after['fbk-01'], undefined);
    assert.equal(after['tt-01']?.state, 'open');
    assert.equal(wasIndexedDbTouched(), false);
    return `remaining keys=${JSON.stringify(Object.keys(after))}, indexedDbTouched=false`;
  });

  // Test 6: api/extract sanitizes unknown skipIds, ignores skipIds on primary, never disables fallback silently
  await test('Test 6: skipIds sanitization, primary isolation, SSRF & 2MB cap', async () => {
    let statusCode = 0;
    let bodyJson: Record<string, unknown> = {};
    const makeRes = () => ({
      setHeader: () => {},
      status: (s: number) => {
        statusCode = s;
        return {
          json: (data: Record<string, unknown>) => {
            bodyJson = data;
          },
          end: () => {},
        };
      },
    });

    // Private IP blocked (SSRF)
    await extractHandler(
      {
        method: 'POST',
        headers: {},
        body: { url: 'http://127.0.0.1:3000/secret' },
      } as never,
      makeRes() as never
    );
    assert.equal(statusCode, 400);

    assert.equal(await validatePublicHttpUrl('http://169.254.169.254/latest/meta-data/'), null);
    assert.equal(await validatePublicHttpUrl('http://[::1]/'), null);

    // 2MB body cap enforcement
    const oversized = new Response('x'.repeat(2 * 1024 * 1024 + 1024));
    await assert.rejects(() => readResponseTextLimited(oversized), /response_too_large/);

    // Unknown/bogus skipIds sent to primary must be ignored and return 0 skippedByClient
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response('<html></html>', { status: 200 })) as typeof fetch;
      await extractHandler(
        {
          method: 'POST',
          headers: {},
          body: {
            url: 'https://www.tiktok.com/@test/video/7000000000000000009',
            phase: 'primary',
            skipIds: ['fake-1', 'fake-2', 'fb-01', 'tt-00', 'shared-01', 'fbk-01'],
          },
        } as never,
        makeRes() as never
      );
      const counts = bodyJson.counts as { skippedByClient?: number; phase?: string; attempted?: number };
      assert.equal(counts?.phase, 'primary');
      assert.equal(counts?.skippedByClient, 0);
      assert.equal(counts?.attempted, 1);

      // Bogus IDs sent to fallback must NOT increment skippedByClient
      globalThis.fetch = (async () => new Response('Forbidden', { status: 403 })) as typeof fetch;
      await extractHandler(
        {
          method: 'POST',
          headers: {},
          body: {
            url: 'https://www.tiktok.com/@test/video/7000000000000000009',
            phase: 'fallback',
            skipIds: ['not-a-real-id', 'evil-999'],
          },
        } as never,
        makeRes() as never
      );
      const fbCounts = bodyJson.counts as {
        skippedByClient?: number;
        total?: number;
        attempted?: number;
        notYetAttempted?: number;
        succeeded?: number;
        http403?: number;
        http429?: number;
        challenge?: number;
        parseFailed?: number;
        timeout?: number;
        otherFailed?: number;
        cancelled?: number;
      };
      assert.equal(fbCounts?.skippedByClient, 0);
      assert.equal(fbCounts?.attempted, 3);
      assert.equal(
        fbCounts?.total,
        (fbCounts?.skippedByClient || 0) +
          (fbCounts?.attempted || 0) +
          (fbCounts?.notYetAttempted || 0)
      );
      return `SSRF=blocked, 2MB cap=enforced, primarySkipped=${counts?.skippedByClient}, bogusFallbackSkipped=${fbCounts?.skippedByClient}`;
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // Test 7: Race winner cancels 2 slow siblings and reconciles cancelled + notYetAttempted exactly
  await test('Test 7: Winner cancels 2 slow siblings with exact counts math', async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        // Fast valid TikWM JSON response for tt-00 path; slow abortable hang for siblings
        if (urlStr.includes('tikwm.com')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                id: '7000000000000000099',
                title: 'Mock Sample',
                duration: 12,
                play: 'https://example.com/mock.mp4',
                cover: 'https://example.com/mock.jpg',
                author: { nickname: 'tester' },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (init?.method === 'HEAD' && urlStr.includes('example.com/mock')) {
          return new Response('', {
            status: 200,
            headers: { 'content-type': 'video/mp4' },
          });
        }
        return await new Promise<Response>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('slow-done')), 4000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true }
          );
        });
      }) as typeof fetch;

      const out = await runOrchestratedExtraction(
        'https://www.tiktok.com/@test/video/7000000000000000099',
        {
          phase: 'platform',
          batchOffset: 0,
          batchSize: 3,
          prioritizeProviderIds: ['tt-01', 'tt-02', 'tt-00'],
        }
      );
      assert.equal(out.ok, true);
      const c = out.payload.counts!;
      assert.equal(c.total, c.skippedByClient + c.attempted + c.notYetAttempted);
      assert.equal(
        c.attempted,
        c.succeeded +
          c.http403 +
          c.http429 +
          c.challenge +
          c.parseFailed +
          c.timeout +
          c.otherFailed +
          c.cancelled
      );
      assert.equal(c.succeeded, 1);
      assert.equal(c.cancelled, 2);
      assert.equal(c.attempted, 3);
      return `winner=${out.payload.succeededId}, counts=${JSON.stringify(c)}`;
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // Test 8: TikTok tt-00 runs solo first (batchSize forced to 1)
  await test('Test 8: TikTok tt-00 solo fast-path invokes exactly 1 provider', async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('tikwm.com')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                id: '7000000000000000088',
                title: 'Solo Sample',
                duration: 10,
                play: 'https://example.com/solo.mp4',
                cover: 'https://example.com/solo.jpg',
                author: { nickname: 'solo' },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (init?.method === 'HEAD' && urlStr.includes('example.com/solo')) {
          return new Response('', {
            status: 200,
            headers: { 'content-type': 'video/mp4' },
          });
        }
        throw new Error(`unexpected sibling call: ${urlStr}`);
      }) as typeof fetch;

      const out = await runOrchestratedExtraction(
        'https://www.tiktok.com/@test/video/7000000000000000088',
        { phase: 'platform', batchOffset: 0, batchSize: 3 }
      );
      assert.equal(out.ok, true);
      assert.equal(out.payload.succeededId, 'tt-00');
      const c = out.payload.counts!;
      assert.equal(c.attempted, 1);
      assert.equal(c.succeeded, 1);
      assert.equal(c.cancelled, 0);
      assert.equal(c.total, c.skippedByClient + c.attempted + c.notYetAttempted);
      return `winner=${out.payload.succeededId}, attempted=${c.attempted}, notYetAttempted=${c.notYetAttempted}`;
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // Test 9: Spoofed domains, private/reserved/IPv6-mapped IPs, credentials, redirect-to-private & header stripping
  await test('Test 9: SSRF guard blocks spoofing, reserved IPs, creds, private redirects & strips auth', async () => {
    assert.equal(isExactHostOrSubdomain('evil-tiktok.com', 'tiktok.com'), false);
    assert.equal(isExactHostOrSubdomain('facebook.com.evil.com', 'facebook.com'), false);
    assert.equal(isExactHostOrSubdomain('www.tiktok.com', 'tiktok.com'), true);
    assert.equal(detectPlatformFromUrl('https://evil-tiktok.com/@a/video/1'), 'web');
    assert.equal(detectPlatformFromUrl('https://evil-youtube.com/watch?v=12345678901'), 'web');
    assert.equal(detectPlatformFromUrl('https://facebook.com.evil.com/reel/123'), 'web');

    const blockedUrls = [
      'http://127.0.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://[::ffff:7f00:1]/',
      'http://[::ffff:a9fe:a9fe]/',
      'http://192.0.2.1/',
      'http://198.18.0.1/',
      'https://user:pass@example.com/video.mp4',
      'http://example.com/video.mp4',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
    ];
    for (const bad of blockedUrls) {
      assert.equal(await validatePublicHttpsUrl(bad), null, `expected rejected: ${bad}`);
    }

    const origFetch = globalThis.fetch;
    try {
      // Redirect to private IP must be rejected before issuing second fetch
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response('', {
          status: 302,
          headers: { location: 'http://127.0.0.1:8080/internal' },
        });
      }) as typeof fetch;
      await assert.rejects(() => safeFetch('https://example.com/start'), /غير مسموح/);
      assert.equal(fetchCalls, 1);

      // Cross-host redirect must strip Authorization and Cookie headers
      let seenAuthOnSecond: string | null = 'unset';
      let seenCookieOnSecond: string | null = 'unset';
      let hop = 0;
      globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        hop += 1;
        if (hop === 1) {
          return new Response('', {
            status: 302,
            headers: { location: 'https://www.iana.org/' },
          });
        }
        const h = new Headers(init?.headers || {});
        seenAuthOnSecond = h.get('authorization');
        seenCookieOnSecond = h.get('cookie');
        return new Response('ok', { status: 200 });
      }) as typeof fetch;
      await safeFetch(
        'https://example.com/a',
        { headers: { Authorization: 'Bearer secret', Cookie: 'sid=123' } },
        3,
        { forwardCookiesOnRedirect: true }
      );
      assert.equal(seenAuthOnSecond, null);
      assert.equal(seenCookieOnSecond, null);
      return `blocked=${blockedUrls.length}, privateRedirect=blocked, crossHostHeadersStripped=true`;
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // Test 10: HTTPS-only media/embed/client sanitizers & hardened sanitizeFilename
  await test('Test 10: HTTPS-only URL sanitizers & filename traversal defense', () => {
    const badSchemes = [
      'javascript:alert(1)',
      'data:text/html,hi',
      'blob:https://example.com/123',
      'http://cdn.example.com/v.mp4',
      'https://user:pass@cdn.example.com/v.mp4',
    ];
    for (const u of badSchemes) {
      assert.equal(sanitizeHttpsUrlOrNull(u), null, `server sanitizer should reject ${u}`);
      assert.equal(isSafeHttpsUrl(u), false, `client sanitizer should reject ${u}`);
    }
    assert.equal(isSafeHttpsUrl('https://cdn.example.com/video.mp4'), true);
    assert.equal(isSafeYouTubeEmbedUrl('https://www.youtube.com/embed/jNQXAC9IVRw'), true);
    assert.equal(isSafeYouTubeEmbedUrl('https://evil.com/embed/jNQXAC9IVRw'), false);
    assert.equal(isSafeYouTubeEmbedUrl('javascript:alert(1)'), false);

    const cleaned = sanitizeMediaResultForClient({
      thumbnail: 'http://insecure.example/t.jpg',
      embedUrl: 'https://evil.com/embed/jNQXAC9IVRw',
      formats: [
        { directUrl: 'https://cdn.example.com/ok.mp4' },
        { directUrl: 'javascript:alert(1)' },
        { directUrl: 'http://cdn.example.com/bad.mp4' },
      ],
    });
    assert.equal(cleaned.thumbnail, null);
    assert.equal(cleaned.embedUrl, null);
    assert.equal(cleaned.formats?.length, 1);

    const f1 = sanitizeFilename('../../etc/passwd', 'mp4;evil');
    assert.ok(!f1.includes('..') && !f1.includes('/') && !f1.includes(';'));
    assert.ok(f1.endsWith('.mp4evil'));
    const f2 = sanitizeFilename('...hidden', '../js');
    assert.ok(!f2.startsWith('.'));
    assert.ok(f2.endsWith('.js'));
    return `sanitizedFormats=1/3, safeFilename=${f1}`;
  });

  // Test 11: skipIds cap=16, trusted IP priority, prod Same-Origin CORS & stripped prod metadata
  await test('Test 11: skipIds cap=16, trusted IP priority, prod CORS & stripped prod response', async () => {
    const manyIds = [
      'tt-00', 'tt-01', 'tt-02', 'tt-03', 'tt-04', 'tt-05', 'tt-06', 'tt-07',
      'tt-08', 'tt-09', 'fb-01', 'fb-02', 'fb-11', 'fb-12', 'ig-01', 'ig-09', 'ig-10', 'tw-11', 'pi-11', 'yt-08', 'bogus-id',
    ];
    const filtered = sanitizeIdList(manyIds, true);
    assert.equal(filtered.length, MAX_SKIP_IDS);
    assert.equal(MAX_SKIP_IDS, 16);
    assert.ok(!filtered.includes('bogus-id'));

    const ip = getTrustedClientIp({
      headers: {
        'x-vercel-forwarded-for': '203.0.113.10, 198.51.100.2',
        'x-real-ip': '198.51.100.9',
        'x-forwarded-for': '1.2.3.4, 5.6.7.8',
      },
      socket: { remoteAddress: '9.9.9.9' },
    } as never);
    assert.equal(ip, '203.0.113.10');

    const ipFallback = getTrustedClientIp({
      headers: { 'x-forwarded-for': 'spoofed.ip, 198.51.100.77' },
      socket: { remoteAddress: '9.9.9.9' },
    } as never);
    assert.equal(ipFallback, '198.51.100.77');

    const origEnv = process.env.NODE_ENV;
    const origFetch = globalThis.fetch;
    try {
      process.env.NODE_ENV = 'production';
      let statusCode = 0;
      let bodyJson: Record<string, unknown> = {};
      const headersOut: Record<string, string> = {};
      const makeRes = () => ({
        setHeader: (k: string, v: string) => {
          headersOut[k.toLowerCase()] = v;
        },
        status: (s: number) => {
          statusCode = s;
          return {
            json: (data: Record<string, unknown>) => {
              bodyJson = data;
            },
            end: () => {},
          };
        },
      });

      // Cross-origin rejected with 403 in production
      const allowed = enforceSameOriginCors(
        {
          headers: { origin: 'https://evil.example', host: 'mediasafe.vercel.app' },
        } as never,
        makeRes() as never
      );
      assert.equal(allowed, false);
      assert.equal(statusCode, 403);
      assert.equal(headersOut['vary'], 'Origin');
      assert.equal(headersOut['access-control-allow-origin'], undefined);

      // Production success response strips succeededId/failedIds/blockedIds/counts/_meta
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('tikwm.com')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                id: '7000000000000000077',
                title: 'Prod Strip Test',
                duration: 8,
                play: 'https://example.com/prod.mp4',
                cover: 'https://example.com/prod.jpg',
                author: { nickname: 'prod' },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (init?.method === 'HEAD' && urlStr.includes('example.com/prod')) {
          return new Response('', {
            status: 200,
            headers: { 'content-type': 'video/mp4' },
          });
        }
        return new Response('', { status: 404 });
      }) as typeof fetch;

      await extractHandler(
        {
          method: 'POST',
          headers: {
            host: 'mediasafe.vercel.app',
            origin: 'https://mediasafe.vercel.app',
            'content-type': 'application/json',
          },
          body: {
            url: 'https://www.tiktok.com/@test/video/7000000000000000077',
            phase: 'platform',
            batchOffset: 0,
          },
        } as never,
        makeRes() as never
      );
      assert.equal(statusCode, 200);
      assert.equal('succeededId' in bodyJson, false);
      assert.equal('failedIds' in bodyJson, false);
      assert.equal('blockedIds' in bodyJson, false);
      assert.equal('counts' in bodyJson, false);
      assert.equal('_meta' in bodyJson, false);
      return `skipCap=${filtered.length}, ipPriority=${ip}/${ipFallback}, prodCors=403, prodSuccessStripped=true`;
    } finally {
      process.env.NODE_ENV = origEnv;
      globalThis.fetch = origFetch;
    }
  });

  // Test 12: documented public JSON APIs (X / Pinterest / Instagram / YouTube)
  await test('Test 12: public JSON API providers parse direct CDN media', async () => {
    const origFetch = globalThis.fetch;
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = typeof input === 'string' ? input : input.toString();
        if (u.includes('api.fxtwitter.com')) {
          return json({
            code: 200,
            status: {
              text: 'hello',
              author: { screen_name: 'NASA' },
              media: {
                videos: [
                  {
                    duration: 30,
                    thumbnail_url: 'https://pbs.twimg.com/thumb.jpg',
                    formats: [
                      { container: 'mp4', url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/1280x720/a.mp4' },
                      { container: 'm3u8', url: 'https://video.twimg.com/ext_tw_video/1/pu/pl/a.m3u8' },
                    ],
                  },
                ],
              },
            },
          });
        }
        if (u.includes('widgets.pinterest.com')) {
          return json({
            data: [
              {
                title: 'pin',
                images: { orig: { url: 'https://i.pinimg.com/originals/a.jpg', height: 1920 } },
                videos: {
                  video_list: {
                    V_720P: { url: 'https://v1.pinimg.com/videos/a.mp4', width: 1080, height: 1920, duration: 29000 },
                    V_HLSV4: { url: 'https://v1.pinimg.com/videos/a.m3u8' },
                  },
                },
                pinner: { full_name: 'Tester' },
              },
            ],
          });
        }
        if (u.includes('socialtap.dev/v1/instagram')) {
          return json({
            data: {
              caption: 'reel',
              duration_ms: 13000,
              author: { username: 'nasa' },
              thumbnail_url: 'https://scontent.cdninstagram.com/t.jpg',
              media: [
                { type: 'video', url: 'https://scontent.cdninstagram.com/v.mp4', height: 1280 },
              ],
            },
          });
        }
        if (u.includes('socialtap.dev/v1/youtube')) {
          return json({
            data: {
              title: 'Me at the zoo',
              duration_ms: 19000,
              channel: { name: 'jawed' },
              thumbnail_url: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hq.jpg',
              files: [
                { type: 'video', container: 'mp4', height: 240, is_video_only: true, size_bytes: 433081, url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=133' },
                { type: 'audio', container: 'm4a', size_bytes: 309288, url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=140' },
              ],
            },
          });
        }
        return new Response('', { status: 404 });
      }) as typeof fetch;

      const fx = await probeSingleProvider('tw-10', 'https://x.com/NASA/status/2102748685792596449');
      const pin = await probeSingleProvider('pi-10', 'https://www.pinterest.com/pin/543387511310747191/');
      const ig = await probeSingleProvider('ig-08', 'https://www.instagram.com/reel/DggJ6HXJodo/');
      const yt = await probeSingleProvider('yt-07', 'https://www.youtube.com/watch?v=jNQXAC9IVRw');
      assert.equal(fx.ok, true, `fx ${JSON.stringify(fx)}`);
      assert.equal(pin.ok, true, `pin ${JSON.stringify(pin)}`);
      assert.equal(ig.ok, true, `ig ${JSON.stringify(ig)}`);
      assert.equal(yt.ok, true, `yt ${JSON.stringify(yt)}`);
      assert.ok(fx.qualities >= 1 && pin.qualities >= 1 && ig.qualities >= 1 && yt.qualities >= 2);
      return `fx=${fx.qualities} pin=${pin.qualities} ig=${ig.qualities} yt=${yt.qualities} qualities`;
    } finally {
      globalThis.fetch = origFetch;
    }
  });


  // Test 13: v2.6.0 proven external fallbacks
  await test('Test 13: v2.6.0 external fallback providers parse direct media', async () => {
    const origFetch = globalThis.fetch;
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    const html = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = typeof input === 'string' ? input : input.toString();
        if (u.includes('cedds-api.duckdns.org')) return json({ answer: { url: 'https://video-iad3-2.xx.fbcdn.net/v/a_720p.mp4', thumbnail: 'https://scontent.xx.fbcdn.net/t.jpg', title: 'reel' } });
        if (u.includes('fbdowns.com')) return json({ video: [{ quality_label: 'High quality', height: 720, direct_url: 'https://video-lga3-3.xx.fbcdn.net/v/b_360p.mp4' }] });
        if (u.includes('drummerduck.com')) return json({ ok: true, data: { text: 'Video by nasa', thumbnail: 'https://scontent.cdninstagram.com/t.jpg', media: [{ poster: 'https://scontent.cdninstagram.com/p.jpg', height: 1280, variants: [{ bitrate: 100, height: 1280, url: 'https://scontent.cdninstagram.com/low.mp4' }, { bitrate: 900, height: 1280, url: 'https://scontent.cdninstagram.com/high.mp4' }] }] } });
        if (u.includes('oginstagram.com/reel/')) return html('<meta property="og:title" content="NASA (@nasa)"><meta property="og:video" content="https://www.oginstagram.com/offload/DggJ6HXJodo/1"><meta property="og:video:height" content="1280"><meta property="og:image" content="https://scontent.cdninstagram.com/i.jpg">');
        if (u.includes('oginstagram.com/offload/')) return new Response('', { status: 302, headers: { location: 'https://scontent.cdninstagram.com/final.mp4' } });
        if (u.includes('instagram.com/reel/') && u.includes('/embed/')) return html('{"video_url":"https:\\/\\/scontent.cdninstagram.com\\/embed.mp4","dimensions":{"height":1280,"width":720},"video_duration":13.7,"display_url":"https:\\/\\/scontent.cdninstagram.com\\/d.jpg"}');
        if (u.includes('xcopy.uk')) return html('<meta property="og:description" content="post"><video poster="https://pbs.twimg.com/media/a.jpg" data-url="https://video.twimg.com/amplify_video/1/vid/avc1/1920x1080/a.mp4"></video><video data-url="https://video.twimg.com/tweet_video/reply.mp4"></video>');
        if (u.includes('pinclip.app')) return json({ title: 'pin', videoUrl: 'https://v1.pinimg.com/videos/a_720w.mp4', videoWidth: 1080, videoHeight: 1920, thumbnail: 'https://i.pinimg.com/t.jpg' });
        if (u.includes('pintodownload.com')) return html('<video src="https://v1.pinimg.com/videos/b_720w.mp4" poster="https://i.pinimg.com/p.jpg"></video>');
        if (u.includes('api.invidious.io')) return json([['yt.example.com', { type: 'https', api: true, cors: true, uri: 'https://yt.example.com' }]]);
        if (u.includes('yt.example.com/api/v1/videos/')) return json({ title: 'Me at the zoo', author: 'jawed', lengthSeconds: 19, formatStreams: [], videoThumbnails: [{ url: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hq.jpg' }], adaptiveFormats: [
          { itag: 140, type: 'audio/mp4', bitrate: 130000, container: 'm4a', size: '309288' },
          { itag: 140, type: 'audio/mp4', bitrate: 130000, container: 'm4a', size: '309288' },
          { itag: 134, type: 'video/mp4', height: 240, container: 'mp4', size: '322379' },
        ] });
        return new Response('', { status: 404 });
      }) as typeof fetch;

      const cases: Array<[string, string]> = [
        ['fb-11', 'https://www.facebook.com/reel/2166091230582141/'],
        ['fb-12', 'https://www.facebook.com/reel/2166091230582141/'],
        ['ig-09', 'https://www.instagram.com/reel/DggJ6HXJodo/'],
        ['ig-10', 'https://www.instagram.com/reel/DggJ6HXJodo/'],
        ['ig-11', 'https://www.instagram.com/reel/DggJ6HXJodo/'],
        ['tw-11', 'https://x.com/NASA/status/2102748685792596449'],
        ['pi-11', 'https://www.pinterest.com/pin/950118852663821178/'],
        ['pi-12', 'https://www.pinterest.com/pin/950118852663821178/'],
        ['yt-08', 'https://www.youtube.com/watch?v=jNQXAC9IVRw'],
      ];
      const parts: string[] = [];
      for (const [id, url] of cases) {
        const r = await probeSingleProvider(id, url);
        assert.equal(r.ok, true, `${id} ${JSON.stringify(r)}`);
        assert.ok(r.directHttps, `${id} directHttps`);
        parts.push(`${id}=${r.qualities}`);
      }
      return parts.join(' ');
    } finally {
      globalThis.fetch = origFetch;
    }
  });


  const failed = results.filter((r) => !r.pass);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
