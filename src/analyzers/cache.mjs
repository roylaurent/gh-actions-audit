/**
 * GitHub Actions Cache Health, Eviction-Thrashing, Prefix Profiling,
 * and Deep-Log Hit-Rate Analyzer.
 */

import { REPO_CACHE_LIMIT_BYTES } from "../pricing.mjs";
import { formatBytes, normalizeCacheKeyPrefix, parseIsoMs, round } from "../utils.mjs";

const NEVER_REUSED_DELTA_MS = 120 * 1000; // <= 2m between created_at and last_accessed_at indicates write-only
const DEFAULT_STALE_DAYS = 5;

/**
 * Analyzes GitHub Actions cache entries, usage cap, thrashing risk, and optional job logs.
 *
 * @param {{
 *   available: boolean,
 *   usage: { active_caches_size_in_bytes?: number, active_caches_count?: number } | null,
 *   caches: any[],
 *   defaultBranch?: string,
 *   jobLogs?: Array<{ jobId: number, jobName: string, workflowName?: string, text: string }>,
 *   limitBytes?: number,
 *   staleDays?: number,
 *   nowMs?: number
 * }} input
 */
export function analyzeCaches({
  available = false,
  usage = null,
  caches = [],
  defaultBranch = "main",
  jobLogs = [],
  limitBytes = REPO_CACHE_LIMIT_BYTES,
  staleDays = DEFAULT_STALE_DAYS,
  nowMs = Date.now(),
}) {
  const effectiveLimitBytes =
    Number.isFinite(limitBytes) && limitBytes > 0 ? limitBytes : REPO_CACHE_LIMIT_BYTES;
  const effectiveStaleDays =
    Number.isFinite(staleDays) && staleDays > 0 ? staleDays : DEFAULT_STALE_DAYS;

  const logHitRate = analyzeCacheLogs(jobLogs);

  if (!available) {
    return {
      available: false,
      usageBytes: 0,
      limitBytes: effectiveLimitBytes,
      utilizationPct: 0,
      activeCount: 0,
      listedCount: 0,
      truncated: false,
      staleDaysThreshold: effectiveStaleDays,
      thrashing: { detected: false, severity: "none", reasons: [], dailyCreationBytes: 0, daysToFillCap: null },
      prefixes: [],
      neverReused: { count: 0, bytes: 0, shareOfBytes: 0, entries: [] },
      staleEntries: { count: 0, bytes: 0, shareOfBytes: 0, entries: [] },
      prBranchBloat: { count: 0, bytes: 0, shareOfBytes: 0 },
      pruneCandidates: [],
      logHitRate,
    };
  }

  const totalListedBytes = caches.reduce((sum, c) => sum + (Number(c.size_in_bytes) || 0), 0);
  const usageBytes = Number(usage?.active_caches_size_in_bytes ?? totalListedBytes);
  const activeCount = Number(usage?.active_caches_count ?? caches.length);
  const utilizationPct = effectiveLimitBytes > 0 ? usageBytes / effectiveLimitBytes : 0;
  const truncated = activeCount > caches.length;

  const defaultRef = `refs/heads/${defaultBranch}`;
  const prefixMap = new Map();
  const neverReusedEntries = [];
  const staleEntries = [];
  const pruneCandidates = [];

  let neverReusedBytes = 0;
  let staleBytes = 0;
  let prBranchCount = 0;
  let prBranchBytes = 0;
  let createdLast24hBytes = 0;
  let createdLast24hCount = 0;
  let oldestCreatedMs = Infinity;
  let newestCreatedMs = 0;

  for (const c of caches) {
    const size = Number(c.size_in_bytes) || 0;
    const createdMs = parseIsoMs(c.created_at);
    const accessedMs = parseIsoMs(c.last_accessed_at) ?? createdMs;
    const ageDays = createdMs !== null ? Math.max(0, (nowMs - createdMs) / 86400000) : 0;
    const idleDays = accessedMs !== null ? Math.max(0, (nowMs - accessedMs) / 86400000) : 0;

    if (createdMs !== null) {
      if (createdMs < oldestCreatedMs) oldestCreatedMs = createdMs;
      if (createdMs > newestCreatedMs) newestCreatedMs = createdMs;
      if (nowMs - createdMs <= 86400000) {
        createdLast24hBytes += size;
        createdLast24hCount++;
      }
    }

    // Write-only / never-reused cache: created > 30 mins ago and last_accessed_at is essentially created_at
    const accessDeltaMs = createdMs !== null && accessedMs !== null ? Math.abs(accessedMs - createdMs) : 0;
    const isNeverReused =
      createdMs !== null && nowMs - createdMs > 30 * 60 * 1000 && accessDeltaMs <= NEVER_REUSED_DELTA_MS;
    const isStale = idleDays >= effectiveStaleDays;
    const isPrOrFeatureRef = Boolean(c.ref && c.ref !== defaultRef);

    if (isNeverReused) {
      neverReusedBytes += size;
      neverReusedEntries.push({
        id: c.id,
        key: c.key,
        ref: c.ref,
        sizeBytes: size,
        ageDays: round(ageDays, 1),
      });
    }

    if (isStale) {
      staleBytes += size;
      staleEntries.push({
        id: c.id,
        key: c.key,
        ref: c.ref,
        sizeBytes: size,
        idleDays: round(idleDays, 1),
      });
    }

    if (isPrOrFeatureRef) {
      prBranchCount++;
      prBranchBytes += size;
    }

    // Candidate for safe pruning: stale OR (never-reused AND older than 24h AND on non-default branch)
    if (isStale || (isNeverReused && ageDays >= 1 && isPrOrFeatureRef)) {
      pruneCandidates.push({
        id: c.id,
        key: c.key,
        ref: c.ref || "",
        sizeBytes: size,
        reason: isStale
          ? `Untouched for ${round(idleDays, 1)}d`
          : `Never reused after creation (${round(ageDays, 1)}d old on ${c.ref})`,
      });
    }

    const prefix = normalizeCacheKeyPrefix(c.key);
    if (!prefixMap.has(prefix)) {
      prefixMap.set(prefix, {
        prefix,
        count: 0,
        bytes: 0,
        neverReusedCount: 0,
        neverReusedBytes: 0,
        staleCount: 0,
        reusedCount: 0,
        refs: new Set(),
        sampleKey: c.key,
      });
    }
    const p = prefixMap.get(prefix);
    p.count++;
    p.bytes += size;
    if (isNeverReused) {
      p.neverReusedCount++;
      p.neverReusedBytes += size;
    } else if (createdMs !== null && nowMs - createdMs > 30 * 60 * 1000) {
      p.reusedCount++;
    }
    if (isStale) p.staleCount++;
    if (c.ref) p.refs.add(c.ref);
  }

  const spanDays =
    Number.isFinite(oldestCreatedMs) && newestCreatedMs > oldestCreatedMs
      ? Math.max(0.25, (newestCreatedMs - oldestCreatedMs) / 86400000)
      : 1;

  // Estimate daily cache creation churn rate
  const dailyCreationBytes =
    createdLast24hBytes > 0 ? createdLast24hBytes : totalListedBytes / spanDays;
  const daysToFillCap = dailyCreationBytes > 0 ? effectiveLimitBytes / dailyCreationBytes : null;
  const oldestEntryAgeDays = Number.isFinite(oldestCreatedMs)
    ? round(Math.max(0, (nowMs - oldestCreatedMs) / 86400000), 1)
    : null;

  const capLabel = formatBytes(effectiveLimitBytes);
  const thrashingReasons = [];
  let thrashingSeverity = "none";

  if (utilizationPct >= 0.85) {
    thrashingReasons.push(
      `Cache storage is at ${round(utilizationPct * 100, 1)}% of the ${capLabel} repo limit — GitHub actively evicts LRU caches.`
    );
    thrashingSeverity = "high";
  } else if (utilizationPct >= 0.70) {
    thrashingReasons.push(
      `Cache storage is at ${round(utilizationPct * 100, 1)}% of the ${capLabel} repo limit (approaching eviction threshold).`
    );
    thrashingSeverity = "medium";
  }

  if (daysToFillCap !== null && daysToFillCap < 7 && utilizationPct >= 0.5) {
    thrashingReasons.push(
      `High churn rate: new caches fill the ${capLabel} cap every ~${round(daysToFillCap, 1)} days (GitHub retains caches up to 7 days).`
    );
    thrashingSeverity = "high";
  }

  if (oldestEntryAgeDays !== null && oldestEntryAgeDays < 2.5 && utilizationPct >= 0.80 && activeCount >= 15) {
    thrashingReasons.push(
      `Oldest surviving cache is only ${oldestEntryAgeDays} days old while storage is near ${capLabel} — strong indicator of eviction thrashing.`
    );
    thrashingSeverity = "high";
  }

  const denomBytes = Math.max(totalListedBytes, 1);
  const neverReusedShare = totalListedBytes > 0 ? neverReusedBytes / denomBytes : 0;
  if (neverReusedShare >= 0.40 && neverReusedEntries.length >= 5) {
    thrashingReasons.push(
      `${round(neverReusedShare * 100, 1)}% of cache storage (${neverReusedEntries.length} entries) was written once and NEVER reused (likely volatile cache keys like github.sha or missing restore-keys).`
    );
    if (thrashingSeverity === "none") thrashingSeverity = "medium";
  }

  const prefixes = [...prefixMap.values()]
    .map((p) => {
      const evaluated = p.reusedCount + p.neverReusedCount;
      const reuseRate = evaluated > 0 ? p.reusedCount / evaluated : null;
      return {
        prefix: p.prefix,
        count: p.count,
        bytes: p.bytes,
        shareOfBytes: totalListedBytes > 0 ? round(p.bytes / denomBytes, 4) : 0,
        neverReusedCount: p.neverReusedCount,
        neverReusedBytes: p.neverReusedBytes,
        reuseRate: reuseRate !== null ? round(reuseRate, 4) : null,
        staleCount: p.staleCount,
        distinctRefs: p.refs.size,
        sampleKey: p.sampleKey,
      };
    })
    .sort((a, b) => b.bytes - a.bytes);

  pruneCandidates.sort((a, b) => b.sizeBytes - a.sizeBytes);

  return {
    available: true,
    usageBytes,
    limitBytes: effectiveLimitBytes,
    utilizationPct: round(utilizationPct, 4),
    activeCount,
    listedCount: caches.length,
    truncated,
    staleDaysThreshold: effectiveStaleDays,
    oldestEntryAgeDays,
    createdLast24hCount,
    createdLast24hBytes,
    thrashing: {
      detected: thrashingSeverity !== "none",
      severity: thrashingSeverity,
      reasons: thrashingReasons,
      dailyCreationBytes: Math.round(dailyCreationBytes),
      daysToFillCap: daysToFillCap !== null ? round(daysToFillCap, 1) : null,
    },
    prefixes,
    neverReused: {
      count: neverReusedEntries.length,
      bytes: neverReusedBytes,
      shareOfBytes: round(neverReusedShare, 4),
      entries: neverReusedEntries.sort((a, b) => b.sizeBytes - a.sizeBytes).slice(0, 15),
    },
    staleEntries: {
      count: staleEntries.length,
      bytes: staleBytes,
      shareOfBytes: totalListedBytes > 0 ? round(staleBytes / denomBytes, 4) : 0,
      entries: staleEntries.sort((a, b) => b.sizeBytes - a.sizeBytes).slice(0, 15),
    },
    prBranchBloat: {
      count: prBranchCount,
      bytes: prBranchBytes,
      shareOfBytes: totalListedBytes > 0 ? round(prBranchBytes / denomBytes, 4) : 0,
    },
    pruneCandidates,
    logHitRate,
  };
}

/**
 * Parses GitHub Actions job logs for empirical cache hits, prefix restores, and misses.
 *
 * Correctly reconciles real GitHub Actions log ordering where:
 *   - Restore step prints: `Cache restored from key: <key>` (early in job)
 *   - Post step prints:    `Cache hit occurred on the primary key <key>, not saving cache.` (end of job)
 * so exact primary hits are NEVER double-counted as both prefix restores and exact hits.
 *
 * @param {Array<{ jobId: number, jobName: string, workflowName?: string, text: string }>} jobLogs
 */
export function analyzeCacheLogs(jobLogs = []) {
  if (!jobLogs.length) {
    return {
      sampledJobs: 0,
      totalLookups: 0,
      exactHits: 0,
      prefixRestores: 0,
      misses: 0,
      saves: 0,
      hitRate: null,
      exactHitRate: null,
      byKey: [],
    };
  }

  let exactHits = 0;
  let prefixRestores = 0;
  let misses = 0;
  let saves = 0;
  const byPrefix = new Map();

  const touchPrefix = (rawKey) => {
    const prefix = normalizeCacheKeyPrefix(rawKey || "unknown-cache");
    if (!byPrefix.has(prefix)) {
      byPrefix.set(prefix, { prefix, exactHits: 0, prefixRestores: 0, misses: 0 });
    }
    return byPrefix.get(prefix);
  };

  for (const { text } of jobLogs) {
    if (!text) continue;
    const lines = text.split(/\r?\n/);

    // Pass 1 (per job): collect restored keys, primary-hit keys, and missed keys
    const restoredKeys = [];
    const primaryHitCounts = new Map();
    const missedKeys = [];

    for (const rawLine of lines) {
      const line = rawLine.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/, "").trim();
      if (!line) continue;

      const primaryHitMatch = line.match(/Cache hit occurred on the primary key\s+(.+?)(?:,|$)/i);
      if (primaryHitMatch) {
        const k = primaryHitMatch[1].trim();
        primaryHitCounts.set(k, (primaryHitCounts.get(k) || 0) + 1);
        continue;
      }

      const restoredMatch = line.match(/Cache restored from key:\s*(.+)$/i);
      if (restoredMatch) {
        restoredKeys.push(restoredMatch[1].trim());
        continue;
      }

      const missMatch = line.match(/Cache not found for input keys:\s*(.+)$/i);
      if (missMatch) {
        const firstKey = missMatch[1].split(",")[0].trim();
        missedKeys.push(firstKey);
        continue;
      }

      if (/Cache saved with key:/i.test(line)) {
        saves++;
      }
    }

    // Pass 2 (per job): classify each restored key as exact hit vs fallback prefix restore
    for (const key of restoredKeys) {
      const remainingExact = primaryHitCounts.get(key) || 0;
      if (remainingExact > 0) {
        primaryHitCounts.set(key, remainingExact - 1);
        exactHits++;
        touchPrefix(key).exactHits++;
      } else {
        prefixRestores++;
        touchPrefix(key).prefixRestores++;
      }
    }

    // Any primary hit lines without a corresponding restore line still count as exact hits
    for (const [key, count] of primaryHitCounts.entries()) {
      for (let i = 0; i < count; i++) {
        exactHits++;
        touchPrefix(key).exactHits++;
      }
    }

    for (const key of missedKeys) {
      misses++;
      touchPrefix(key).misses++;
    }
  }

  const totalLookups = exactHits + prefixRestores + misses;
  const hitRate = totalLookups > 0 ? round((exactHits + prefixRestores) / totalLookups, 4) : null;
  const exactHitRate = totalLookups > 0 ? round(exactHits / totalLookups, 4) : null;

  const byKey = [...byPrefix.values()]
    .map((entry) => {
      const total = entry.exactHits + entry.prefixRestores + entry.misses;
      return {
        ...entry,
        total,
        hitRate: total > 0 ? round((entry.exactHits + entry.prefixRestores) / total, 4) : 0,
      };
    })
    .sort((a, b) => b.total - a.total);

  return {
    sampledJobs: jobLogs.length,
    totalLookups,
    exactHits,
    prefixRestores,
    misses,
    saves,
    hitRate,
    exactHitRate,
    byKey,
  };
}
