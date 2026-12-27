import fs from 'node:fs';
import path from 'node:path';
import {
  probeSingleProvider,
  runOrchestratedExtraction,
  type ExtractionCounts,
} from '../api/_lib/orchestrator.ts';
import {
  getFallbackProviders,
  getProvidersForPlatform,
  type RegistryPlatform,
} from '../api/_lib/providerRegistry.ts';

type ProbePlatform = 'facebook' | 'tiktok' | 'instagram' | 'twitter' | 'pinterest' | 'youtube';

interface PlatformInput {
  platform: ProbePlatform;
  url?: string;
}

function loadUrlMap(): Record<ProbePlatform, string | undefined> {
  const localPath = path.resolve(process.cwd(), 'scripts/test-urls.local.json');
  let localMap: Record<string, string> = {};
  if (fs.existsSync(localPath)) {
    try {
      localMap = JSON.parse(fs.readFileSync(localPath, 'utf8'));
    } catch {
      console.warn('WARN: Failed to parse scripts/test-urls.local.json');
    }
  }

  return {
    facebook: process.env.TEST_URL_FACEBOOK || localMap.facebook,
    tiktok: process.env.TEST_URL_TIKTOK || localMap.tiktok,
    instagram: process.env.TEST_URL_INSTAGRAM || localMap.instagram,
    twitter: process.env.TEST_URL_TWITTER || localMap.twitter,
    pinterest: process.env.TEST_URL_PINTEREST || localMap.pinterest,
    youtube: process.env.TEST_URL_YOUTUBE || localMap.youtube,
  };
}

function assertCountsMath(counts: ExtractionCounts, label: string) {
  const totalSum = counts.skippedByClient + counts.attempted + counts.notYetAttempted;
  const attemptSum =
    counts.succeeded +
    counts.http403 +
    counts.http429 +
    counts.challenge +
    counts.parseFailed +
    counts.timeout +
    counts.otherFailed +
    counts.cancelled;
  return {
    label,
    totalMatches: counts.total === totalSum,
    attemptedMatches: counts.attempted === attemptSum,
    totalExpected: counts.total,
    totalActual: totalSum,
    attemptedExpected: counts.attempted,
    attemptedActual: attemptSum,
  };
}

function addBatchCounts(acc: ExtractionCounts, batch: ExtractionCounts) {
  acc.attempted += batch.attempted;
  acc.succeeded += batch.succeeded;
  acc.http403 += batch.http403;
  acc.http429 += batch.http429;
  acc.challenge += batch.challenge;
  acc.parseFailed += batch.parseFailed;
  acc.timeout += batch.timeout;
  acc.otherFailed += batch.otherFailed;
  acc.cancelled += batch.cancelled;
  acc.deadlineReached = acc.deadlineReached || batch.deadlineReached;
  acc.notYetAttempted = Math.max(0, acc.total - acc.skippedByClient - acc.attempted);
}

async function probeOne(input: PlatformInput, initialSkipIds: string[] = []) {
  const platformTotal = getProvidersForPlatform(input.platform, new Set()).length;
  if (!input.url) {
    return {
      platform: input.platform,
      status: 'SKIPPED_NO_URL',
      latencyMs: 0,
      qualities: 0,
      directHttps: false,
      mediaType: '-',
      succeededId: null as string | null,
      diagnosticCode: 'missing_test_url',
      counts: null as ExtractionCounts | null,
      reconciliation: null as ReturnType<typeof assertCountsMath> | null,
      providerTotal: platformTotal,
    };
  }

  const started = Date.now();
  const requestStartedAt = Date.now();
  const skipSet = new Set(initialSkipIds);

  // 1. Primary native attempt (only when not simulating full bypass)
  if (initialSkipIds.length === 0) {
    const primary = await runOrchestratedExtraction(input.url, {
      phase: 'primary',
      requestStartedAt,
    });
    if (primary.ok) {
      const first = primary.payload.formats[0];
      const counts = primary.payload.counts || null;
      return {
        platform: input.platform,
        status: 'OK',
        latencyMs: Date.now() - started,
        qualities: primary.payload.formats.length,
        directHttps: Boolean(first?.directUrl?.startsWith('https://')),
        mediaType: primary.payload.mediaType,
        succeededId: primary.payload.succeededId,
        diagnosticCode: null,
        counts,
        reconciliation: counts ? assertCountsMath(counts, `${input.platform}:primary`) : null,
        providerTotal: platformTotal,
      };
    }
  }

  // 2. Platform batches
  const platformSkipped = getProvidersForPlatform(input.platform, new Set()).filter((p) =>
    skipSet.has(p.id)
  ).length;
  const totalCounts: ExtractionCounts = {
    total: platformTotal,
    skippedByClient: platformSkipped,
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
    elapsedMs: 0,
    phase: 'platform',
    notYetAttempted: Math.max(0, platformTotal - platformSkipped),
  };

  let offset = 0;
  let lastCode: string | null = null;
  for (let step = 0; step < 6; step++) {
    const res = await runOrchestratedExtraction(input.url, {
      phase: 'platform',
      skipIds: Array.from(skipSet),
      batchOffset: offset,
      batchSize: 3,
      requestStartedAt,
    });
    if (res.payload.counts) {
      addBatchCounts(totalCounts, res.payload.counts);
    }
    if (res.ok) {
      const first = res.payload.formats[0];
      totalCounts.elapsedMs = Date.now() - started;
      return {
        platform: input.platform,
        status: initialSkipIds.length > 0 ? 'OK_FAILOVER' : 'OK',
        simulatedSkipIds: initialSkipIds,
        latencyMs: totalCounts.elapsedMs,
        qualities: res.payload.formats.length,
        directHttps: Boolean(first?.directUrl?.startsWith('https://')),
        mediaType: res.payload.mediaType,
        succeededId: res.payload.succeededId,
        diagnosticCode: null,
        counts: totalCounts,
        reconciliation: assertCountsMath(totalCounts, `${input.platform}:platform`),
        providerTotal: totalCounts.total,
      };
    }
    lastCode = res.payload.diagnosticCode || lastCode;
    if (!res.payload.hasMoreInPhase || res.payload.deadlineReached) break;
    offset = res.payload.nextOffset;
  }

  // 3. Fallback batches (only if deadline not hit)
  if (!totalCounts.deadlineReached) {
    let fbOffset = 0;
    const fbProviders = getFallbackProviders(new Set());
    const fbSkipped = fbProviders.filter((p) => skipSet.has(p.id)).length;
    totalCounts.total += fbProviders.length;
    totalCounts.skippedByClient += fbSkipped;
    totalCounts.notYetAttempted = Math.max(
      0,
      totalCounts.total - totalCounts.skippedByClient - totalCounts.attempted
    );
    totalCounts.phase = 'fallback';

    for (let step = 0; step < 4; step++) {
      const res = await runOrchestratedExtraction(input.url, {
        phase: 'fallback',
        skipIds: Array.from(skipSet),
        batchOffset: fbOffset,
        batchSize: 3,
        requestStartedAt,
      });
      if (res.payload.counts) {
        addBatchCounts(totalCounts, res.payload.counts);
      }
      if (res.ok) {
        const first = res.payload.formats[0];
        totalCounts.elapsedMs = Date.now() - started;
        return {
          platform: input.platform,
          status: initialSkipIds.length > 0 ? 'OK_FAILOVER_FALLBACK' : 'OK_FALLBACK',
          simulatedSkipIds: initialSkipIds,
          latencyMs: totalCounts.elapsedMs,
          qualities: res.payload.formats.length,
          directHttps: Boolean(first?.directUrl?.startsWith('https://')),
          mediaType: res.payload.mediaType,
          succeededId: res.payload.succeededId,
          diagnosticCode: null,
          counts: totalCounts,
          reconciliation: assertCountsMath(totalCounts, `${input.platform}:fallback`),
          providerTotal: totalCounts.total,
        };
      }
      lastCode = res.payload.diagnosticCode || lastCode;
      if (!res.payload.hasMoreInPhase || res.payload.deadlineReached) break;
      fbOffset = res.payload.nextOffset;
    }
  }

  totalCounts.elapsedMs = Date.now() - started;
  return {
    platform: input.platform,
    status: 'FAILED',
    simulatedSkipIds: initialSkipIds,
    latencyMs: totalCounts.elapsedMs,
    qualities: 0,
    directHttps: false,
    mediaType: '-',
    succeededId: null,
    diagnosticCode: lastCode,
    counts: totalCounts,
    reconciliation: assertCountsMath(totalCounts, `${input.platform}:failed`),
    providerTotal: totalCounts.total,
  };
}

function getArgValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return null;
  return process.argv[idx + 1] || null;
}

function inferPlatformForProvider(id: string): ProbePlatform {
  if (id.startsWith('fb-')) return 'facebook';
  if (id.startsWith('tt-')) return 'tiktok';
  if (id.startsWith('ig-')) return 'instagram';
  if (id.startsWith('tw-')) return 'twitter';
  if (id.startsWith('pin-')) return 'pinterest';
  if (id.startsWith('yt-')) return 'youtube';
  return 'tiktok';
}

async function runSingleList(
  ids: string[],
  url: string,
  timeoutMs: number
) {
  const rows = [];
  for (const id of ids) {
    const res = await probeSingleProvider(id, url, timeoutMs);
    const status = res.ok
      ? 'PROVEN_WORKING'
      : res.blocked
      ? `BLOCKED_${(res.reason || 'challenge').toUpperCase()}`
      : `FAILED_${(res.reason || 'otherFailed').toUpperCase()}`;
    rows.push({
      id: res.id,
      status,
      ok: res.ok,
      blocked: res.blocked,
      latencyMs: res.latencyMs,
      qualities: res.qualities,
      mediaKind: res.ok ? (res.directHttps ? 'direct_https_cdn' : 'non_https_or_relative') : '-',
      mediaType: res.mediaType,
      diagnosticCode: res.ok ? 'ok' : res.reason || 'otherFailed',
    });
  }
  return rows;
}

async function main() {
  const urlMap = loadUrlMap();
  const timeoutMs = Number(getArgValue('--timeout') || 5500);

  // Mode 1: Single opaque provider ID
  const singleId = getArgValue('--single');
  if (singleId) {
    const urlArg = getArgValue('--url') || urlMap[inferPlatformForProvider(singleId)];
    if (!urlArg) {
      throw new Error(`Missing URL for --single ${singleId}. Pass --url or TEST_URL_*.`);
    }
    const rows = await runSingleList([singleId], urlArg, timeoutMs);
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  // Mode 2: Every provider in one platform individually
  const allPlatform = getArgValue('--all-platform') as RegistryPlatform | null;
  if (allPlatform) {
    const includeFallback = process.argv.includes('--include-fallback');
    const urlArg =
      getArgValue('--url') ||
      (allPlatform !== 'fallback' ? urlMap[allPlatform as ProbePlatform] : undefined);
    if (!urlArg) {
      throw new Error(`Missing URL for --all-platform ${allPlatform}. Pass --url or TEST_URL_*.`);
    }
    const entries =
      allPlatform === 'fallback'
        ? getFallbackProviders(new Set())
        : [
            ...getProvidersForPlatform(allPlatform, new Set()),
            ...(includeFallback ? getFallbackProviders(new Set()) : []),
          ];
    const rows = await runSingleList(
      entries.map((e) => e.id),
      urlArg,
      timeoutMs
    );
    console.log(
      JSON.stringify(
        {
          platform: allPlatform,
          testedCount: rows.length,
          provenWorkingCount: rows.filter((r) => r.ok).length,
          blockedCount: rows.filter((r) => r.blocked).length,
          failedCount: rows.filter((r) => !r.ok && !r.blocked).length,
          providers: rows,
        },
        null,
        2
      )
    );
    return;
  }

  // Mode 3: Simulated failover test (skipIds)
  const simFailRaw = getArgValue('--simulate-fail');
  if (simFailRaw) {
    const skipIds = simFailRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const platArg = (getArgValue('--platform') || 'tiktok') as ProbePlatform;
    const urlArg = getArgValue('--url') || urlMap[platArg];
    if (!urlArg) {
      throw new Error(`Missing URL for --simulate-fail on ${platArg}.`);
    }
    const result = await probeOne({ platform: platArg, url: urlArg }, skipIds);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  // Mode 4: Standard platform sweep
  const onlyPlat = getArgValue('--platform') as ProbePlatform | null;
  const targets: ProbePlatform[] = onlyPlat
    ? [onlyPlat]
    : ['facebook', 'tiktok', 'instagram', 'twitter', 'pinterest', 'youtube'];
  const rows = [];
  for (const p of targets) {
    rows.push(await probeOne({ platform: p, url: urlMap[p] }));
  }
  console.log(JSON.stringify(rows, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
