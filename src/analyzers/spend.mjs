/**
 * Spend, Billing-Rounding, Runner Tier, Event, and Failure-Waste Analyzer.
 */

import { classifyRunner, computeBilledMinutes, DEFAULT_RATES_2026, getRatePerMinute } from "../pricing.mjs";
import { durationSeconds, round } from "../utils.mjs";

/**
 * Analyzes workflow runs and their jobs to quantify:
 * - Actual execution minutes vs GitHub's per-job ceiling billed minutes
 * - Exact rounding waste (minutes & USD)
 * - Spend by workflow, runner tier, and trigger event
 * - Wasted spend on failed & cancelled runs
 * - Top rounding offenders (tiny jobs or jobs barely crossing a minute boundary)
 *
 * @param {{
 *   runs: any[],
 *   jobsByRun: Map<number, any[]>,
 *   rates?: Record<string, number>,
 *   days?: number,
 *   hitMaxRuns?: boolean,
 *   isPrivate?: boolean
 * }} input
 */
export function analyzeSpend({
  runs = [],
  jobsByRun = new Map(),
  rates = DEFAULT_RATES_2026,
  days = 14,
  hitMaxRuns = false,
  isPrivate = true,
}) {
  const runById = new Map(runs.map((r) => [r.id, r]));

  let totalJobs = 0;
  let hostedJobs = 0;
  let selfHostedJobs = 0;

  let actualSecondsTotal = 0;
  let actualHostedSeconds = 0;
  let actualSelfHostedSeconds = 0;
  let billedMinutesTotal = 0;
  let roundingWasteMinutesTotal = 0;

  let totalCostUsd = 0;
  let actualExecutionCostUsd = 0;
  let roundingWasteCostUsd = 0;
  let failedCostUsd = 0;
  let failedBilledMinutes = 0;
  let cancelledCostUsd = 0;
  let cancelledBilledMinutes = 0;

  const byWorkflow = new Map();
  const byRunner = new Map();
  const byEvent = new Map();
  const byJobKey = new Map();

  for (const run of runs) {
    const jobs = jobsByRun.get(run.id) || [];
    const wfName = run.name || run.path || `Workflow #${run.workflow_id || run.id}`;
    const event = run.event || "unknown";

    if (!byWorkflow.has(wfName)) {
      byWorkflow.set(wfName, {
        workflow: wfName,
        path: run.path || "",
        runs: 0,
        jobs: 0,
        failedJobs: 0,
        cancelledJobs: 0,
        actualMinutes: 0,
        billedMinutes: 0,
        roundingWasteMinutes: 0,
        costUsd: 0,
        roundingWasteUsd: 0,
        failedCostUsd: 0,
      });
    }
    const wfEntry = byWorkflow.get(wfName);
    wfEntry.runs++;

    if (!byEvent.has(event)) {
      byEvent.set(event, { event, runs: 0, jobs: 0, billedMinutes: 0, costUsd: 0 });
    }
    const evEntry = byEvent.get(event);
    evEntry.runs++;

    for (const job of jobs) {
      if (job.conclusion === "skipped") continue;
      const secs = durationSeconds(job.started_at, job.completed_at);
      if (secs <= 0) continue;

      totalJobs++;
      wfEntry.jobs++;
      evEntry.jobs++;

      const runner = classifyRunner(job.labels, job.runner_name);
      const rate = getRatePerMinute(runner.tier, rates);
      const actualMin = secs / 60;
      const billedMin = runner.hosted ? computeBilledMinutes(secs) : 0;
      const roundingWasteMin = runner.hosted ? Math.max(0, billedMin - actualMin) : 0;

      const jobCost = billedMin * rate;
      const actualCost = actualMin * rate;
      const roundingCost = roundingWasteMin * rate;

      actualSecondsTotal += secs;
      if (runner.hosted) {
        hostedJobs++;
        actualHostedSeconds += secs;
      } else {
        selfHostedJobs++;
        actualSelfHostedSeconds += secs;
      }

      billedMinutesTotal += billedMin;
      roundingWasteMinutesTotal += roundingWasteMin;
      totalCostUsd += jobCost;
      actualExecutionCostUsd += actualCost;
      roundingWasteCostUsd += roundingCost;

      wfEntry.actualMinutes += actualMin;
      wfEntry.billedMinutes += billedMin;
      wfEntry.roundingWasteMinutes += roundingWasteMin;
      wfEntry.costUsd += jobCost;
      wfEntry.roundingWasteUsd += roundingCost;

      evEntry.billedMinutes += billedMin;
      evEntry.costUsd += jobCost;

      if (job.conclusion === "failure" || job.conclusion === "timed_out") {
        wfEntry.failedJobs++;
        wfEntry.failedCostUsd += jobCost;
        failedCostUsd += jobCost;
        failedBilledMinutes += billedMin;
      } else if (job.conclusion === "cancelled") {
        wfEntry.cancelledJobs++;
        cancelledCostUsd += jobCost;
        cancelledBilledMinutes += billedMin;
      }

      if (!byRunner.has(runner.tier)) {
        byRunner.set(runner.tier, {
          tier: runner.tier,
          os: runner.os,
          hosted: runner.hosted,
          ratePerMin: rate,
          jobs: 0,
          actualMinutes: 0,
          billedMinutes: 0,
          roundingWasteMinutes: 0,
          costUsd: 0,
          roundingWasteUsd: 0,
        });
      }
      const rEntry = byRunner.get(runner.tier);
      rEntry.jobs++;
      rEntry.actualMinutes += actualMin;
      rEntry.billedMinutes += billedMin;
      rEntry.roundingWasteMinutes += roundingWasteMin;
      rEntry.costUsd += jobCost;
      rEntry.roundingWasteUsd += roundingCost;

      // Aggregate per (workflow, job name) to uncover billing-rounding & macOS offenders
      const jobKey = `${wfName} :: ${job.name || "unnamed"}`;
      if (!byJobKey.has(jobKey)) {
        byJobKey.set(jobKey, {
          workflow: wfName,
          jobName: job.name || "unnamed",
          runnerTier: runner.tier,
          runnerLabel: runner.label,
          ratePerMin: rate,
          hosted: runner.hosted,
          executions: 0,
          durationsSec: [],
          totalActualMin: 0,
          totalBilledMin: 0,
          totalRoundingWasteMin: 0,
          totalCostUsd: 0,
          totalRoundingWasteUsd: 0,
          justOverBoundaryCount: 0, // e.g., 61s-75s, 121s-135s
          sub30sCount: 0,
          failures: 0,
        });
      }
      const jEntry = byJobKey.get(jobKey);
      jEntry.executions++;
      jEntry.durationsSec.push(secs);
      jEntry.totalActualMin += actualMin;
      jEntry.totalBilledMin += billedMin;
      jEntry.totalRoundingWasteMin += roundingWasteMin;
      jEntry.totalCostUsd += jobCost;
      jEntry.totalRoundingWasteUsd += roundingCost;
      if (job.conclusion === "failure" || job.conclusion === "timed_out") jEntry.failures++;
      if (secs <= 30) jEntry.sub30sCount++;
      const remainder = secs % 60;
      if (secs > 60 && remainder > 0 && remainder <= 15) {
        jEntry.justOverBoundaryCount++;
      }
    }
  }

  // Compute actual observation span (for accurate 30-day extrapolation)
  const effectiveDays = computeEffectiveWindowDays(runs, days, hitMaxRuns);
  const monthlyFactor = effectiveDays > 0 ? 30 / effectiveDays : 1;

  const workflows = [...byWorkflow.values()]
    .map((w) => ({
      ...w,
      actualMinutes: round(w.actualMinutes, 2),
      roundingWasteMinutes: round(w.roundingWasteMinutes, 2),
      roundingWastePct: w.billedMinutes > 0 ? round(w.roundingWasteMinutes / w.billedMinutes, 4) : 0,
      costUsd: round(w.costUsd, 4),
      monthlyCostUsd: round(w.costUsd * monthlyFactor, 2),
      roundingWasteUsd: round(w.roundingWasteUsd, 4),
      failedCostUsd: round(w.failedCostUsd, 4),
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.billedMinutes - a.billedMinutes);

  const runners = [...byRunner.values()]
    .map((r) => ({
      ...r,
      actualMinutes: round(r.actualMinutes, 2),
      roundingWasteMinutes: round(r.roundingWasteMinutes, 2),
      costUsd: round(r.costUsd, 4),
      monthlyCostUsd: round(r.costUsd * monthlyFactor, 2),
      roundingWasteUsd: round(r.roundingWasteUsd, 4),
      shareOfCost: totalCostUsd > 0 ? round(r.costUsd / totalCostUsd, 4) : 0,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.actualMinutes - a.actualMinutes);

  const events = [...byEvent.values()]
    .map((e) => ({
      ...e,
      costUsd: round(e.costUsd, 4),
      shareOfCost: totalCostUsd > 0 ? round(e.costUsd / totalCostUsd, 4) : 0,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.runs - a.runs);

  const jobSummaries = [...byJobKey.values()].map((j) => {
    const avgSec = j.durationsSec.reduce((a, b) => a + b, 0) / (j.durationsSec.length || 1);
    const wasteRatio = j.totalBilledMin > 0 ? j.totalRoundingWasteMin / j.totalBilledMin : 0;
    return {
      workflow: j.workflow,
      jobName: j.jobName,
      runnerTier: j.runnerTier,
      runnerLabel: j.runnerLabel,
      ratePerMin: j.ratePerMin,
      hosted: j.hosted,
      executions: j.executions,
      avgSeconds: round(avgSec, 1),
      totalActualMin: round(j.totalActualMin, 2),
      totalBilledMin: j.totalBilledMin,
      totalRoundingWasteMin: round(j.totalRoundingWasteMin, 2),
      roundingWasteRatio: round(wasteRatio, 4),
      totalCostUsd: round(j.totalCostUsd, 4),
      monthlyCostUsd: round(j.totalCostUsd * monthlyFactor, 2),
      totalRoundingWasteUsd: round(j.totalRoundingWasteUsd, 4),
      monthlyRoundingWasteUsd: round(j.totalRoundingWasteUsd * monthlyFactor, 2),
      justOverBoundaryCount: j.justOverBoundaryCount,
      sub30sCount: j.sub30sCount,
      failureRate: j.executions > 0 ? round(j.failures / j.executions, 4) : 0,
    };
  });

  const roundingOffenders = jobSummaries
    .filter(
      (j) =>
        j.hosted &&
        j.executions >= 2 &&
        (j.roundingWasteRatio >= 0.30 || (j.roundingWasteRatio >= 0.15 && j.justOverBoundaryCount >= 2))
    )
    .sort((a, b) => b.totalRoundingWasteUsd - a.totalRoundingWasteUsd || b.totalRoundingWasteMin - a.totalRoundingWasteMin)
    .slice(0, 10);

  const actualHostedMinutes = actualHostedSeconds / 60;
  const roundingWastePct = billedMinutesTotal > 0 ? roundingWasteMinutesTotal / billedMinutesTotal : 0;

  return {
    isPrivate,
    windowDaysRequested: days,
    effectiveWindowDays: round(effectiveDays, 2),
    hitMaxRuns: Boolean(hitMaxRuns),
    monthlyFactor: round(monthlyFactor, 3),
    totals: {
      runs: runs.length,
      jobs: totalJobs,
      hostedJobs,
      selfHostedJobs,
      actualMinutes: round(actualSecondsTotal / 60, 2),
      actualHostedMinutes: round(actualHostedMinutes, 2),
      actualSelfHostedMinutes: round(actualSelfHostedSeconds / 60, 2),
      billedMinutes: billedMinutesTotal,
      roundingWasteMinutes: round(roundingWasteMinutesTotal, 2),
      roundingWastePct: round(roundingWastePct, 4),
      totalCostUsd: round(totalCostUsd, 4),
      actualExecutionCostUsd: round(actualExecutionCostUsd, 4),
      roundingWasteCostUsd: round(roundingWasteCostUsd, 4),
      failedCostUsd: round(failedCostUsd, 4),
      failedBilledMinutes,
      cancelledCostUsd: round(cancelledCostUsd, 4),
      cancelledBilledMinutes,
      projectedMonthlyCostUsd: round(totalCostUsd * monthlyFactor, 2),
      projectedMonthlyBilledMinutes: Math.round(billedMinutesTotal * monthlyFactor),
      projectedMonthlyRoundingWasteUsd: round(roundingWasteCostUsd * monthlyFactor, 2),
      projectedMonthlyFailedCostUsd: round(failedCostUsd * monthlyFactor, 2),
    },
    workflows,
    runners,
    events,
    jobSummaries,
    roundingOffenders,
    runCountWithJobs: [...runById.keys()].filter((id) => (jobsByRun.get(id) || []).length > 0).length,
  };
}

function computeEffectiveWindowDays(runs, requestedDays, hitMaxRuns) {
  if (!runs.length) return requestedDays;
  const timestamps = runs
    .map((r) => Date.parse(r.created_at))
    .filter((t) => Number.isFinite(t));
  if (timestamps.length < 2) return requestedDays;
  const oldest = Math.min(...timestamps);
  const newest = Math.max(...timestamps);
  const spanDays = (newest - oldest) / 86400000;
  // Only compress the extrapolation window if we actually hit `--max-runs` before covering the full window
  if (hitMaxRuns && spanDays < requestedDays) {
    return Math.max(0.5, spanDays);
  }
  return requestedDays;
}
