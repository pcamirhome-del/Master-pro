import type { InspectedMedia } from '../types/media';

type ExtractionPhase = 'primary' | 'platform' | 'fallback';
type CircuitState = 'closed' | 'open' | 'half-open';

interface CircuitRecord {
  state: CircuitState;
  failures: number;
  successes: number;
  cooldownUntil: number;
  avgLatencyMs: number;
  reason?: 'blocked' | 'transient';
}

type CircuitMap = Record<string, CircuitRecord>;

interface ExtractApiMeta {
  succeededId?: string | null;
  failedIds?: string[];
  blockedIds?: string[];
  phase?: ExtractionPhase;
  latencyMs?: number;
}

interface ExtractApiResponse extends InspectedMedia {
  succeededId?: string | null;
  failedIds?: string[];
  blockedIds?: string[];
  _meta?: ExtractApiMeta;
}

export type DiagnosticCode =
  | 'short_url_resolve_failed'
  | 'private_or_unavailable'
  | 'photo_post_unsupported'
  | 'all_providers_blocked'
  | 'deadline_reached'
  | 'no_media_links_parsed';

export interface ExtractionCounts {
  total: number;
  skippedByClient: number;
  attempted: number;
  succeeded: number;
  http403: number;
  http429: number;
  challenge: number;
  parseFailed: number;
  timeout: number;
  otherFailed: number;
  cancelled: number;
  deadlineReached: boolean;
  elapsedMs: number;
  phase: ExtractionPhase;
  notYetAttempted: number;
}

export class ExtractionError extends Error {
  diagnosticCode?: DiagnosticCode;
  counts?: ExtractionCounts;

  constructor(
    message: string,
    diagnosticCode?: DiagnosticCode,
    counts?: ExtractionCounts
  ) {
    super(message);
    this.name = 'ExtractionError';
    this.diagnosticCode = diagnosticCode;
    this.counts = counts;
  }
}

interface ExtractApiFailure {
  error?: string;
  succeededId?: null;
  failedIds?: string[];
  blockedIds?: string[];
  nextOffset?: number;
  hasMoreInPhase?: boolean;
  deadlineReached?: boolean;
  diagnosticCode?: DiagnosticCode;
  skippedReason?: 'client_cooldown';
  counts?: ExtractionCounts;
}

const DIAGNOSTIC_MESSAGES: Record<DiagnosticCode, string> = {
  short_url_resolve_failed:
    'تعذر توسيع الرابط المختصر من تيك توك. يرجى نسخ الرابط الكامل ثم المحاولة مرة أخرى.',
  private_or_unavailable:
    'هذا المقطع خاص أو محذوف أو غير متاح للعامة حالياً.',
  photo_post_unsupported:
    'تعذر استخراج صور هذا المنشور حالياً. تأكد أن المنشور عام ثم اضغط «إعادة المحاولة».',
  all_providers_blocked:
    'تم تقييد مسارات الاستخراج مؤقتاً. يمكنك الانتظار قليلاً أو الضغط على «إعادة ضبط المسارات والمحاولة».',
  deadline_reached:
    'انتهت المهلة الزمنية لمحاولة الاستخراج قبل اكتمال باقي المسارات. اضغط «إعادة المحاولة».',
  no_media_links_parsed:
    'تعذر العثور على روابط وسائط مباشرة قابلة للتحميل لهذا الرابط حالياً.',
};

export const CIRCUIT_STORAGE_KEY = 'mediasafe-provider-cb-v1';
export const BLOCKED_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes for explicit block/rate-limit
export const TRANSIENT_COOLDOWN_MS = 60 * 1000; // 1 minute for transient errors
const FAILURE_THRESHOLD = 2;
const BATCH_SIZE = 3;
const PHASE_TIMEOUT_MS = 5500;
const TIKTOK_PHASE_TIMEOUT_MS = 11500;
const TOTAL_CLIENT_BUDGET_MS = 18500;
const MAX_SKIP_IDS_SENT = 12;

const UNSUPPORTED_PLATFORM_AR_MESSAGE =
  'هذه المنصة (Facebook / Instagram / X / Pinterest / YouTube) غير مدعومة حالياً لاستخراج روابط التحميل المباشرة من الخوادم السحابية. يدعم الاستخراج المباشر حالياً TikTok فقط؛ يمكنك استخدام اختصار الآيفون كبديل.';

function isTikTokUrl(rawUrl: string): boolean {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return (
      isExactHostOrSub(h, 'tiktok.com') ||
      isExactHostOrSub(h, 'vm.tiktok.com') ||
      isExactHostOrSub(h, 'vt.tiktok.com')
    );
  } catch {
    return false;
  }
}

function isCurrentlyUnprovenPlatform(rawUrl: string): boolean {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return (
      isExactHostOrSub(h, 'facebook.com') ||
      isExactHostOrSub(h, 'fb.watch') ||
      isExactHostOrSub(h, 'fb.com') ||
      isExactHostOrSub(h, 'instagram.com') ||
      isExactHostOrSub(h, 'instagr.am') ||
      isExactHostOrSub(h, 'twitter.com') ||
      isExactHostOrSub(h, 'x.com') ||
      isExactHostOrSub(h, 't.co') ||
      isExactHostOrSub(h, 'pinterest.com') ||
      isExactHostOrSub(h, 'pin.it') ||
      isExactHostOrSub(h, 'youtube.com') ||
      isExactHostOrSub(h, 'youtu.be')
    );
  } catch {
    return false;
  }
}

function isExactHostOrSub(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  const d = domain.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

function sanitizeMediaUrls(media: InspectedMedia): InspectedMedia {
  const isHttps = (raw: string | null | undefined) => {
    if (typeof raw !== 'string') return false;
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' && !u.username && !u.password;
    } catch {
      return false;
    }
  };
  const safeFormats = Array.isArray(media.formats)
    ? media.formats.filter((f) => isHttps(f?.directUrl))
    : [];
  const safeThumb = isHttps(media.thumbnail) ? media.thumbnail : null;
  const safeEmbed =
    isHttps(media.embedUrl) &&
    /^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/[a-zA-Z0-9_-]{11}(?:[?#]|$)/i.test(
      media.embedUrl || ''
    )
      ? media.embedUrl
      : null;
  return { ...media, thumbnail: safeThumb, embedUrl: safeEmbed, formats: safeFormats };
}

export const STATUS_INITIAL = 'جاري جلب الجودات المتاحة...';
export const STATUS_FALLBACK = 'جاري المحاولة عبر مسار بديل...';

const DEFAULT_ERROR_MESSAGE =
  'تعذر استخراج جودات التحميل لهذا الرابط حالياً بسبب خصوصية الفيديو أو قيود الحماية من السحابة. تأكد أن المقطع عام ثم اضغط «إعادة المحاولة».';

export function loadCircuitMap(): CircuitMap {
  try {
    const raw = window.localStorage.getItem(CIRCUIT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};

    const now = Date.now();
    const map = parsed as CircuitMap;
    let clamped = false;
    // Automatically transition Open -> Half-Open once cooldown elapses,
    // and clamp legacy 45-minute cooldown timestamps down to max 5m/1m.
    for (const [id, rec] of Object.entries(map)) {
      if (!rec || typeof rec !== 'object') continue;
      const maxAllowed =
        rec.reason === 'transient' ? TRANSIENT_COOLDOWN_MS : BLOCKED_COOLDOWN_MS;
      const normalizedCooldown =
        rec.cooldownUntil > now + maxAllowed ? now + maxAllowed : rec.cooldownUntil || 0;
      if (normalizedCooldown !== rec.cooldownUntil) {
        clamped = true;
      }

      if (rec.state === 'open' && normalizedCooldown <= now) {
        map[id] = { ...rec, state: 'half-open', cooldownUntil: normalizedCooldown };
        clamped = true;
      } else if (!rec.state) {
        map[id] = {
          state: normalizedCooldown > now ? 'open' : 'closed',
          failures: rec.failures || 0,
          successes: rec.successes || 0,
          cooldownUntil: normalizedCooldown,
          avgLatencyMs: rec.avgLatencyMs || 0,
          reason: rec.reason,
        };
        clamped = true;
      } else if (normalizedCooldown !== rec.cooldownUntil) {
        map[id] = { ...rec, cooldownUntil: normalizedCooldown };
      }
    }
    if (clamped) {
      saveCircuitMap(map);
    }
    return map;
  } catch {
    return {};
  }
}

function saveCircuitMap(map: CircuitMap): void {
  try {
    window.localStorage.setItem(CIRCUIT_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

/** Returns opaque provider IDs currently in the Open state (within cooldown), capped to MAX_SKIP_IDS_SENT. */
export function getSkipIds(map: CircuitMap): string[] {
  const now = Date.now();
  return Object.entries(map)
    .filter(([, rec]) => rec && rec.state === 'open' && rec.cooldownUntil > now)
    .map(([id]) => id)
    .slice(0, MAX_SKIP_IDS_SENT);
}

function getPlatformIdPrefixes(url: string): string[] {
  try {
    const h = new URL(url).hostname.toLowerCase();
    if (
      isExactHostOrSub(h, 'facebook.com') ||
      isExactHostOrSub(h, 'fb.watch') ||
      isExactHostOrSub(h, 'fb.com')
    ) {
      return ['fb-', 'shared-01', 'shared-02', 'fbk-'];
    }
    if (
      isExactHostOrSub(h, 'tiktok.com') ||
      isExactHostOrSub(h, 'vm.tiktok.com') ||
      isExactHostOrSub(h, 'vt.tiktok.com')
    ) {
      return ['tt-', 'shared-', 'fbk-'];
    }
    if (
      isExactHostOrSub(h, 'twitter.com') ||
      isExactHostOrSub(h, 'x.com') ||
      isExactHostOrSub(h, 't.co')
    ) {
      return ['tw-', 'shared-', 'fbk-'];
    }
    if (
      isExactHostOrSub(h, 'instagram.com') ||
      isExactHostOrSub(h, 'instagr.am')
    ) {
      return ['ig-', 'shared-', 'fbk-'];
    }
    if (isExactHostOrSub(h, 'youtube.com') || isExactHostOrSub(h, 'youtu.be')) {
      return ['yt-', 'shared-03', 'shared-04', 'fbk-'];
    }
    if (
      isExactHostOrSub(h, 'pinterest.com') ||
      isExactHostOrSub(h, 'pin.it')
    ) {
      return ['pi-', 'shared-01', 'fbk-'];
    }
  } catch {
    // malformed URL
  }
  return ['shared-', 'fbk-'];
}

/** Clears circuit-breaker cooldown records ONLY for this platform in localStorage (never IndexedDB). */
export function resetPlatformCircuit(url: string): void {
  const prefixes = getPlatformIdPrefixes(url);
  const map = loadCircuitMap();
  let changed = false;
  for (const id of Object.keys(map)) {
    if (prefixes.some((prefix) => id === prefix || id.startsWith(prefix))) {
      delete map[id];
      changed = true;
    }
  }
  if (changed) {
    saveCircuitMap(map);
  }
}

function getPrioritizedIds(map: CircuitMap): string[] {
  return Object.entries(map)
    .filter(([, rec]) => rec.state === 'closed' && rec.successes > 0)
    .sort((a, b) => {
      if (b[1].successes !== a[1].successes) return b[1].successes - a[1].successes;
      return (a[1].avgLatencyMs || 9999) - (b[1].avgLatencyMs || 9999);
    })
    .map(([id]) => id);
}

export function recordOutcome(
  map: CircuitMap,
  opts: {
    succeededId?: string | null;
    latencyMs?: number;
    failedIds?: string[];
    blockedIds?: string[];
  }
): void {
  const now = Date.now();
  let dirty = false;

  const winner = opts.succeededId;
  if (winner && winner !== 'native-direct' && winner !== 'yt-official-meta') {
    const prev = map[winner] || {
      state: 'closed' as CircuitState,
      failures: 0,
      successes: 0,
      cooldownUntil: 0,
      avgLatencyMs: opts.latencyMs || 500,
    };
    const nextAvg =
      prev.successes > 0 && opts.latencyMs
        ? Math.round(prev.avgLatencyMs * 0.7 + opts.latencyMs * 0.3)
        : opts.latencyMs || prev.avgLatencyMs;

    // Success transitions Closed or Half-Open -> Closed
    map[winner] = {
      state: 'closed',
      failures: 0,
      successes: prev.successes + 1,
      cooldownUntil: 0,
      avgLatencyMs: nextAvg,
    };
    dirty = true;
  }

  for (const id of opts.failedIds || []) {
    const prev = map[id] || {
      state: 'closed' as CircuitState,
      failures: 0,
      successes: 0,
      cooldownUntil: 0,
      avgLatencyMs: 0,
    };
    const failures = prev.failures + 1;
    // Half-Open failure immediately re-opens for 1m transient cooldown;
    // Closed opens after FAILURE_THRESHOLD consecutive failures for 1m.
    const shouldOpen = prev.state === 'half-open' || failures >= FAILURE_THRESHOLD;
    map[id] = {
      ...prev,
      state: shouldOpen ? 'open' : 'closed',
      failures,
      cooldownUntil: shouldOpen ? now + TRANSIENT_COOLDOWN_MS : 0,
      reason: shouldOpen ? 'transient' : prev.reason,
    };
    dirty = true;
  }

  for (const id of opts.blockedIds || []) {
    const prev = map[id] || {
      state: 'closed' as CircuitState,
      failures: 0,
      successes: 0,
      cooldownUntil: 0,
      avgLatencyMs: 0,
    };
    // Explicit 403/429/challenge opens for 5 minutes (not 45 minutes)
    map[id] = {
      ...prev,
      state: 'open',
      failures: prev.failures + 1,
      cooldownUntil: now + BLOCKED_COOLDOWN_MS,
      reason: 'blocked',
    };
    dirty = true;
  }

  if (dirty) {
    saveCircuitMap(map);
  }
}

async function callExtractPhase(
  url: string,
  phase: ExtractionPhase,
  circuitMap: CircuitMap,
  batchOffset: number,
  timeoutMs: number
): Promise<
  | { ok: true; data: ExtractApiResponse }
  | { ok: false; data: ExtractApiFailure; status: number }
> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        phase,
        skipIds: phase === 'primary' ? [] : getSkipIds(circuitMap),
        prioritizeProviderIds: getPrioritizedIds(circuitMap),
        batchOffset,
        batchSize: BATCH_SIZE,
      }),
      signal: controller.signal,
    });

    const json = await res.json().catch(() => ({}));
    if (res.ok) {
      return { ok: true, data: json as ExtractApiResponse };
    }
    return { ok: false, data: json as ExtractApiFailure, status: res.status };
  } finally {
    window.clearTimeout(timer);
  }
}

function detectIsWebOnly(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return !(
      isExactHostOrSub(h, 'facebook.com') ||
      isExactHostOrSub(h, 'fb.watch') ||
      isExactHostOrSub(h, 'fb.com') ||
      isExactHostOrSub(h, 'tiktok.com') ||
      isExactHostOrSub(h, 'vm.tiktok.com') ||
      isExactHostOrSub(h, 'vt.tiktok.com') ||
      isExactHostOrSub(h, 'twitter.com') ||
      isExactHostOrSub(h, 'x.com') ||
      isExactHostOrSub(h, 't.co') ||
      isExactHostOrSub(h, 'instagram.com') ||
      isExactHostOrSub(h, 'instagr.am') ||
      isExactHostOrSub(h, 'youtube.com') ||
      isExactHostOrSub(h, 'youtu.be') ||
      isExactHostOrSub(h, 'pinterest.com') ||
      isExactHostOrSub(h, 'pin.it')
    );
  } catch {
    return true;
  }
}

export async function orchestrateExtraction(
  url: string,
  onStatus?: (message: string) => void
): Promise<InspectedMedia> {
  const circuitMap = loadCircuitMap();
  const startedAt = Date.now();
  const remaining = () => TOTAL_CLIENT_BUDGET_MS - (Date.now() - startedAt);

  onStatus?.(STATUS_INITIAL);

  let metadataOnlyCandidate: InspectedMedia | null = null;
  let lastErrorMessage = DEFAULT_ERROR_MESSAGE;
  let lastDiagnosticCode: DiagnosticCode | undefined;
  let lastCounts: ExtractionCounts | undefined;

  // Phase 1: Native direct extractor + official YouTube metadata preview if available
  try {
    const primaryRes = await callExtractPhase(
      url,
      'primary',
      circuitMap,
      0,
      Math.min(PHASE_TIMEOUT_MS, Math.max(3000, remaining()))
    );
    if (primaryRes.ok) {
      const { _meta, succeededId, failedIds, blockedIds, ...media } = primaryRes.data;
      recordOutcome(circuitMap, {
        succeededId: succeededId ?? _meta?.succeededId,
        failedIds: failedIds ?? _meta?.failedIds,
        blockedIds: blockedIds ?? _meta?.blockedIds,
        latencyMs: _meta?.latencyMs,
      });

      const safeMedia = sanitizeMediaUrls(media);
      if (safeMedia.formats && safeMedia.formats.length > 0) {
        return safeMedia;
      }
      if (safeMedia.metadataOnly || safeMedia.embedUrl) {
        metadataOnlyCandidate = safeMedia;
      }
    } else {
      if (primaryRes.status === 400) {
        throw new ExtractionError(primaryRes.data.error || 'الرابط غير صالح.');
      }
      if (primaryRes.data.diagnosticCode === 'short_url_resolve_failed') {
        throw new ExtractionError(
          DIAGNOSTIC_MESSAGES.short_url_resolve_failed,
          'short_url_resolve_failed',
          primaryRes.data.counts
        );
      }
      if (primaryRes.data.counts) lastCounts = primaryRes.data.counts;
      if (primaryRes.data.diagnosticCode) {
        lastDiagnosticCode = primaryRes.data.diagnosticCode;
        lastErrorMessage =
          primaryRes.data.error || DIAGNOSTIC_MESSAGES[primaryRes.data.diagnosticCode];
      } else if (primaryRes.data.error) {
        lastErrorMessage = primaryRes.data.error;
      }
    }
  } catch (err) {
    if (
      err instanceof ExtractionError &&
      (err.diagnosticCode === 'short_url_resolve_failed' ||
        err.message.includes('الرابط غير صالح'))
    ) {
      throw err;
    }
  }

  // Phase 2: Platform-specific racing (TikTok tt-00 runs solo first with dedicated budget)
  const isWebOnly = detectIsWebOnly(url);
  const isTikTok = isTikTokUrl(url);
  const isUnproven = isCurrentlyUnprovenPlatform(url);
  if (!isWebOnly && remaining() > 2500) {
    onStatus?.(STATUS_FALLBACK);
    let offset = 0;

    // Limit unproven platforms to 1 fast attempt; allow TikTok up to 2 steps (tt-00 solo then fallback batch)
    const maxPlatformSteps = isUnproven ? 1 : 2;
    const platformTimeout = isTikTok ? TIKTOK_PHASE_TIMEOUT_MS : PHASE_TIMEOUT_MS;
    for (let step = 0; step < maxPlatformSteps && remaining() > 2000; step++) {
      try {
        const res = await callExtractPhase(
          url,
          'platform',
          circuitMap,
          offset,
          Math.min(platformTimeout, remaining())
        );

        if (res.ok) {
          const { _meta, succeededId, failedIds, blockedIds, ...media } = res.data;
          recordOutcome(circuitMap, {
            succeededId: succeededId ?? _meta?.succeededId,
            failedIds: failedIds ?? _meta?.failedIds,
            blockedIds: blockedIds ?? _meta?.blockedIds,
            latencyMs: _meta?.latencyMs,
          });
          const safeMedia = sanitizeMediaUrls(media);
          if (safeMedia.formats && safeMedia.formats.length > 0) {
            return metadataOnlyCandidate
              ? {
                  ...safeMedia,
                  title: metadataOnlyCandidate.title || safeMedia.title,
                  thumbnail: metadataOnlyCandidate.thumbnail || safeMedia.thumbnail,
                  duration: metadataOnlyCandidate.duration || safeMedia.duration,
                  uploader: metadataOnlyCandidate.uploader || safeMedia.uploader,
                  embedUrl: metadataOnlyCandidate.embedUrl,
                  metadataOnly: false,
                  notice: null,
                }
              : safeMedia;
          }
        } else {
          // Do NOT penalize providers aborted solely due to global deadline
          if (!res.data.deadlineReached) {
            recordOutcome(circuitMap, {
              failedIds: res.data.failedIds,
              blockedIds: res.data.blockedIds,
            });
          }
          if (res.data.counts) lastCounts = res.data.counts;
          if (res.data.diagnosticCode) {
            lastDiagnosticCode = res.data.diagnosticCode;
            lastErrorMessage =
              DIAGNOSTIC_MESSAGES[res.data.diagnosticCode] ||
              res.data.error ||
              lastErrorMessage;
          } else if (res.data.error) {
            lastErrorMessage = res.data.error;
          }
          if (res.data.diagnosticCode === 'private_or_unavailable') {
            throw new ExtractionError(
              DIAGNOSTIC_MESSAGES.private_or_unavailable,
              'private_or_unavailable',
              res.data.counts
            );
          }
          if (!res.data.hasMoreInPhase || res.data.deadlineReached) break;
          offset = res.data.nextOffset ?? offset + BATCH_SIZE;
        }
      } catch (err) {
        if (err instanceof ExtractionError && err.diagnosticCode === 'private_or_unavailable') {
          throw err;
        }
        break;
      }
    }
  }

  // Phase 3: Global fallback layer (skip for currently unproven platforms to protect Vercel quota)
  if (!isUnproven && remaining() > 2000) {
    onStatus?.(STATUS_FALLBACK);
    let fbOffset = 0;

    for (let step = 0; step < 1 && remaining() > 1800; step++) {
      try {
        const res = await callExtractPhase(
          url,
          'fallback',
          circuitMap,
          fbOffset,
          Math.min(PHASE_TIMEOUT_MS, remaining())
        );

        if (res.ok) {
          const { _meta, succeededId, failedIds, blockedIds, ...media } = res.data;
          recordOutcome(circuitMap, {
            succeededId: succeededId ?? _meta?.succeededId,
            failedIds: failedIds ?? _meta?.failedIds,
            blockedIds: blockedIds ?? _meta?.blockedIds,
            latencyMs: _meta?.latencyMs,
          });
          const safeMedia = sanitizeMediaUrls(media);
          if (safeMedia.formats && safeMedia.formats.length > 0) {
            return metadataOnlyCandidate
              ? {
                  ...safeMedia,
                  title: metadataOnlyCandidate.title || safeMedia.title,
                  thumbnail: metadataOnlyCandidate.thumbnail || safeMedia.thumbnail,
                  duration: metadataOnlyCandidate.duration || safeMedia.duration,
                  uploader: metadataOnlyCandidate.uploader || safeMedia.uploader,
                  embedUrl: metadataOnlyCandidate.embedUrl,
                  metadataOnly: false,
                  notice: null,
                }
              : safeMedia;
          }
        } else {
          // Do NOT penalize providers aborted solely due to global deadline
          if (!res.data.deadlineReached) {
            recordOutcome(circuitMap, {
              failedIds: res.data.failedIds,
              blockedIds: res.data.blockedIds,
            });
          }
          if (res.data.counts) lastCounts = res.data.counts;
          if (res.data.diagnosticCode) {
            lastDiagnosticCode = res.data.diagnosticCode;
            lastErrorMessage =
              DIAGNOSTIC_MESSAGES[res.data.diagnosticCode] ||
              res.data.error ||
              lastErrorMessage;
          } else if (res.data.error) {
            lastErrorMessage = res.data.error;
          }
          if (!res.data.hasMoreInPhase || res.data.deadlineReached) break;
          fbOffset = res.data.nextOffset ?? fbOffset + BATCH_SIZE;
        }
      } catch {
        break;
      }
    }
  }

  if (metadataOnlyCandidate) {
    return metadataOnlyCandidate;
  }

  throw new ExtractionError(
    isUnproven ? UNSUPPORTED_PLATFORM_AR_MESSAGE : lastErrorMessage || DEFAULT_ERROR_MESSAGE,
    lastDiagnosticCode,
    lastCounts
  );
}
