/**
 * CI Health Score (0-100 / A+..F), Daily Spend Trend & Spike Detector,
 * Runner Queue Latency Analyzer, and Artifact Storage Bloat Analyzer.
 */

import { classifyRunner, computeBilledMinutes, DEFAULT_RATES_2026, getRatePerMinute } from "../pricing.mjs";
import { durationSeconds, parseIsoMs, percentile, round } from "../utils.mjs";

const DEFAULT_ARTIFACT_RETENTION_DAYS = 90;

/**
 * Computes runner queue latency (`created_at` -> `started_at`) across jobs
 * and daily spend/minute/failure trends with anomaly spike detection.
 *
 * @param {{
 *   runs: any[],
 *   jobsByRun: Map<number, any[]>,
 *   rates?: Record<string, number>
 * }} input
 */
export function analyzeTrendsAndQueue({ runs = [], jobsByRun = new Map(), rates = DEFAULT_RATES_2026 }) {
  const queueDelaysSec = [];
  const queueByRunner = new Map();
  const dailyMap = new Map();

  for (const run of runs) {
    const dayKey = String(run.created_at || "").slice(0, 10) || "unknown";
    if (!dailyMap.has(dayKey)) {
      dailyMap.set(dayKey, {
        date: dayKey,
        runs: 0,
        jobs: 0,
        failedRuns: 0,
        actualMinutes: 0,
        billedMinutes: 0,
        costUsd: 0,
      });
    }
    const dayEntry = dailyMap.get(dayKey);
    dayEntry.runs++;
    if (run.conclusion === "failure" || run.conclusion === "timed_out") {
      dayEntry.failedRuns++;
    }

    const jobs = jobsByRun.get(run.id) || [];
    for (const job of jobs) {
      if (job.conclusion === "skipped") continue;

      const runner = classifyRunner(job.labels, job.runner_name);
      const secs = durationSeconds(job.started_at, job.completed_at);
      if (secs > 0) {
        const bm = runner.hosted ? computeBilledMinutes(secs) : 0;
        const rate = getRatePerMinute(runner.tier, rates);
        dayEntry.jobs++;
        dayEntry.actualMinutes += secs / 60;
        dayEntry.billedMinutes += bm;
        dayEntry.costUsd += bm * rate;
      }

      // Queue delay: job created_at (or run created_at) -> job started_at
      const queuedAtMs = parseIsoMs(job.created_at) ?? parseIsoMs(run.created_at);
      const startedAtMs = parseIsoMs(job.started_at);
      if (queuedAtMs !== null && startedAtMs !== null && startedAtMs >= queuedAtMs) {
        const qSec = (startedAtMs - queuedAtMs) / 1000;
        // Ignore re-run jobs whose started_at is hours after run.created_at when job.created_at is absent
        if (job.created_at || qSec <= 3600) {
          queueDelaysSec.push(qSec);
          if (!queueByRunner.has(runner.tier)) {
            queueByRunner.set(runner.tier, []);
          }
          queueByRunner.get(runner.tier).push(qSec);
        }
      }
    }
  }

  const daily = [...dailyMap.values()]
    .filter((d) => d.date !== "unknown")
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      ...d,
      actualMinutes: round(d.actualMinutes, 2),
      costUsd: round(d.costUsd, 4),
    }));

  // Detect anomalous spend spikes (> 2x median daily spend and > $0.50)
  const nonZeroDailyCosts = daily.map((d) => d.costUsd).filter((c) => c > 0);
  const medianDailyCost = nonZeroDailyCosts.length ? percentile(nonZeroDailyCosts, 50) : 0;
  const spikes = daily
    .filter((d) => medianDailyCost > 0 && d.costUsd >= Math.max(medianDailyCost * 1.9, medianDailyCost + 0.5))
    .map((d) => ({
      date: d.date,
      costUsd: d.costUsd,
      billedMinutes: d.billedMinutes,
      multiplierVsMedian: round(d.costUsd / medianDailyCost, 1),
    }));

  const queueByTier = [...queueByRunner.entries()]
    .map(([tier, vals]) => ({
      tier,
      jobs: vals.length,
      p50Seconds: round(percentile(vals, 50), 1),
      p95Seconds: round(percentile(vals, 95), 1),
      maxSeconds: round(Math.max(...vals), 1),
    }))
    .sort((a, b) => b.p95Seconds - a.p95Seconds);

  const totalQueueSeconds = queueDelaysSec.reduce((s, v) => s + v, 0);

  return {
    daily,
    medianDailyCostUsd: round(medianDailyCost, 4),
    spikes,
    queue: {
      sampledJobs: queueDelaysSec.length,
      p50Seconds: round(percentile(queueDelaysSec, 50), 1),
      p95Seconds: round(percentile(queueDelaysSec, 95), 1),
      maxSeconds: queueDelaysSec.length ? round(Math.max(...queueDelaysSec), 1) : 0,
      totalWaitMinutes: round(totalQueueSeconds / 60, 1),
      byTier: queueByTier,
    },
  };
}

/**
 * Analyzes repository GitHub Actions Artifacts for storage bloat & excessive retention.
 *
 * @param {{
 *   available: boolean,
 *   artifacts: any[],
 *   nowMs?: number
 * }} input
 */
export function analyzeArtifacts({ available = false, artifacts = [], nowMs = Date.now() }) {
  if (!available) {
    return {
      available: false,
      activeCount: 0,
      totalBytes: 0,
      longRetentionCount: 0,
      longRetentionBytes: 0,
      estimatedMonthlyStorageUsd: 0,
      byName: [],
    };
  }

  const active = artifacts.filter((a) => !a.expired);
  let totalBytes = 0;
  let longRetentionCount = 0;
  let longRetentionBytes = 0;
  const byNameMap = new Map();

  for (const a of active) {
    const size = Number(a.size_in_bytes) || 0;
    totalBytes += size;

    const createdMs = parseIsoMs(a.created_at);
    const expiresMs = parseIsoMs(a.expires_at);
    const retentionDays =
      createdMs !== null && expiresMs !== null && expiresMs > createdMs
        ? Math.round((expiresMs - createdMs) / 86400000)
        : DEFAULT_ARTIFACT_RETENTION_DAYS;

    if (retentionDays > 14) {
      longRetentionCount++;
      longRetentionBytes += size;
    }

    const name = a.name || "unnamed-artifact";
    if (!byNameMap.has(name)) {
      byNameMap.set(name, { name, count: 0, bytes: 0, maxRetentionDays: 0 });
    }
    const entry = byNameMap.get(name);
    entry.count++;
    entry.bytes += size;
    if (retentionDays > entry.maxRetentionDays) entry.maxRetentionDays = retentionDays;
  }

  // GitHub Actions storage overage is ~$0.008/GB-day (~$0.25/GB-month) above free plan quota
  const totalGb = totalBytes / (1024 * 1024 * 1024);
  const estimatedMonthlyStorageUsd = round(totalGb * 0.25, 2);

  const byName = [...byNameMap.values()]
    .map((e) => ({
      ...e,
      shareOfBytes: totalBytes > 0 ? round(e.bytes / totalBytes, 4) : 0,
    }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 10);

  return {
    available: true,
    activeCount: active.length,
    totalBytes,
    longRetentionCount,
    longRetentionBytes,
    estimatedMonthlyStorageUsd,
    byName,
  };
}

/**
 * Computes a transparent 0-100 CI Health Score (Grade A+ to F) across 4 pillars:
 *   1. Billing Efficiency (30 pts)
 *   2. Cache Health       (25 pts)
 *   3. Reliability & Speed(25 pts)
 *   4. Workflow Hygiene   (20 pts)
 */
export function computeHealthScore({ spend, cache, reliability, yaml, trends, artifacts }) {
  // 1. Billing Efficiency (max 30)
  let billing = 30;
  if (spend.totals.runs > 0) {
    // Rounding waste penalty: 0% -> 0, 15% -> -4, 30% -> -10, 50%+ -> -15
    billing -= Math.min(15, Math.round(spend.totals.roundingWastePct * 32));
    // Failed + cancelled cost share penalty
    const totalCost = Math.max(spend.totals.totalCostUsd, 0.0001);
    const wastedRunShare = (spend.totals.failedCostUsd + spend.totals.cancelledCostUsd) / totalCost;
    billing -= Math.min(8, Math.round(wastedRunShare * 25));
    // Heavy macOS cost concentration penalty
    const mac = spend.runners.find((r) => r.tier.startsWith("macos"));
    if (mac && mac.shareOfCost >= 0.60) billing -= 5;
    else if (mac && mac.shareOfCost >= 0.40) billing -= 2;
    // Artifact bloat penalty
    if (artifacts?.available && artifacts.totalBytes > 2 * 1024 ** 3 && artifacts.longRetentionCount >= 5) {
      billing -= 2;
    }
  }
  billing = Math.max(0, Math.min(30, billing));

  // 2. Cache Health (max 25)
  let cacheScore = 25;
  if (cache.available) {
    if (cache.utilizationPct >= 0.90) cacheScore -= 12;
    else if (cache.utilizationPct >= 0.80) cacheScore -= 8;
    else if (cache.utilizationPct >= 0.65) cacheScore -= 4;

    if (cache.thrashing.severity === "high") cacheScore -= 6;
    else if (cache.thrashing.severity === "medium") cacheScore -= 3;

    if (cache.neverReused.shareOfBytes >= 0.50) cacheScore -= 6;
    else if (cache.neverReused.shareOfBytes >= 0.25) cacheScore -= 3;

    if (cache.logHitRate.hitRate !== null && cache.logHitRate.totalLookups >= 4) {
      if (cache.logHitRate.hitRate < 0.40) cacheScore -= 4;
      else if (cache.logHitRate.hitRate < 0.65) cacheScore -= 2;
    }
  }
  cacheScore = Math.max(0, Math.min(25, cacheScore));

  // 3. Reliability & Speed (max 25)
  let reliabilityScore = 25;
  if (spend.totals.runs > 0) {
    const flakyRatio = reliability.flakiness.flakyRunsCount / spend.totals.runs;
    reliabilityScore -= Math.min(10, Math.round(flakyRatio * 45));

    const overlapRatio = reliability.concurrencyOverlap.overlappingRunsCount / spend.totals.runs;
    reliabilityScore -= Math.min(8, Math.round(overlapRatio * 40));

    if (trends?.queue?.p95Seconds >= 120) reliabilityScore -= 5;
    else if (trends?.queue?.p95Seconds >= 45) reliabilityScore -= 2;

    if (trends?.spikes?.length >= 2) reliabilityScore -= 2;
  }
  reliabilityScore = Math.max(0, Math.min(25, reliabilityScore));

  // 4. Workflow Hygiene (max 20)
  let hygiene = 20;
  if (yaml.scannedFiles > 0) {
    for (const f of yaml.findings) {
      if (f.severity === "high") hygiene -= 4;
      else if (f.severity === "medium") hygiene -= 2;
      else hygiene -= 1;
    }
  }
  hygiene = Math.max(0, Math.min(20, hygiene));

  const score = billing + cacheScore + reliabilityScore + hygiene;
  const grade =
    score >= 95
      ? "A+"
      : score >= 90
        ? "A"
        : score >= 82
          ? "B+"
          : score >= 74
            ? "B"
            : score >= 65
              ? "C+"
              : score >= 55
                ? "C"
                : score >= 45
                  ? "D"
                  : "F";

  const status =
    score >= 85 ? "excellent" : score >= 70 ? "good" : score >= 50 ? "needs-attention" : "critical";

  return {
    score,
    grade,
    status,
    pillars: {
      billing: { score: billing, max: 30, pct: round(billing / 30, 3) },
      cache: { score: cacheScore, max: 25, pct: round(cacheScore / 25, 3) },
      reliability: { score: reliabilityScore, max: 25, pct: round(reliabilityScore / 25, 3) },
      hygiene: { score: hygiene, max: 20, pct: round(hygiene / 20, 3) },
    },
  };
}
