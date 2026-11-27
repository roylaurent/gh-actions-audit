/**
 * Step Bottleneck, Flaky Re-run Waste, and Overlapping Concurrency Analyzer.
 */

import { classifyRunner, computeBilledMinutes, DEFAULT_RATES_2026, getRatePerMinute } from "../pricing.mjs";
import { durationSeconds, parseIsoMs, percentile, round } from "../utils.mjs";

const SYSTEM_STEPS = new Set(["Set up job", "Complete job"]);

/**
 * Analyzes step durations, flaky re-runs, and redundant overlapping branch/PR runs.
 *
 * @param {{
 *   runs: any[],
 *   jobsByRun: Map<number, any[]>,
 *   rates?: Record<string, number>,
 *   monthlyFactor?: number
 * }} input
 */
export function analyzeStepsAndReliability({
  runs = [],
  jobsByRun = new Map(),
  rates = DEFAULT_RATES_2026,
  monthlyFactor = 1,
}) {
  const stepMap = new Map();
  let flakyRunsCount = 0;
  let flakyWastedMinutes = 0;
  let flakyWastedUsd = 0;
  const flakyDetails = [];

  // Track runs grouped by (workflow, head_branch) to spot missing concurrency cancellation
  const runsByBranchWf = new Map();

  for (const run of runs) {
    const wfName = run.name || run.path || `Workflow #${run.workflow_id || run.id}`;
    const jobs = jobsByRun.get(run.id) || [];

    // Group for concurrency overlap detection
    if (run.head_branch && (run.event === "pull_request" || run.event === "push")) {
      const groupKey = `${wfName} :: ${run.head_branch}`;
      if (!runsByBranchWf.has(groupKey)) runsByBranchWf.set(groupKey, []);
      runsByBranchWf.get(groupKey).push(run);
    }

    // Detect re-run / flaky behavior:
    // 1) run_attempt > 1 that ultimately succeeded (classic flaky retry)
    // 2) Multiple jobs with identical name inside same run (from filter=all showing failed attempt + succeeded attempt)
    const jobsByName = new Map();
    for (const job of jobs) {
      const key = job.name || "unnamed";
      if (!jobsByName.has(key)) jobsByName.set(key, []);
      jobsByName.get(key).push(job);
    }

    let runFlakyMin = 0;
    let runFlakyUsd = 0;
    const retriedJobs = [];

    for (const [jobName, attempts] of jobsByName.entries()) {
      if (attempts.length > 1) {
        const hasFail = attempts.some((a) => a.conclusion === "failure" || a.conclusion === "timed_out");
        const hasSuccess = attempts.some((a) => a.conclusion === "success");
        if (hasFail && hasSuccess) {
          for (const a of attempts) {
            if (a.conclusion === "failure" || a.conclusion === "timed_out") {
              const secs = durationSeconds(a.started_at, a.completed_at);
              const runner = classifyRunner(a.labels, a.runner_name);
              const bm = runner.hosted ? computeBilledMinutes(secs) : 0;
              const cost = bm * getRatePerMinute(runner.tier, rates);
              runFlakyMin += bm;
              runFlakyUsd += cost;
            }
          }
          retriedJobs.push(jobName);
        }
      }
    }

    // Also handle run_attempt > 1 when API only returned latest jobs
    if (retriedJobs.length === 0 && Number(run.run_attempt || 1) > 1 && run.conclusion === "success") {
      const extraAttempts = Number(run.run_attempt) - 1;
      let runMin = 0;
      let runUsd = 0;
      for (const job of jobs) {
        const secs = durationSeconds(job.started_at, job.completed_at);
        const runner = classifyRunner(job.labels, job.runner_name);
        const bm = runner.hosted ? computeBilledMinutes(secs) : 0;
        runMin += bm;
        runUsd += bm * getRatePerMinute(runner.tier, rates);
      }
      // Conservative estimate: prior failed attempt burned ~60% of successful run time
      runFlakyMin += Math.round(runMin * 0.6 * extraAttempts);
      runFlakyUsd += runUsd * 0.6 * extraAttempts;
      retriedJobs.push(`(run re-tried ${extraAttempts}x)`);
    }

    if (retriedJobs.length > 0) {
      flakyRunsCount++;
      flakyWastedMinutes += runFlakyMin;
      flakyWastedUsd += runFlakyUsd;
      flakyDetails.push({
        runId: run.id,
        workflow: wfName,
        branch: run.head_branch || "",
        attempt: Number(run.run_attempt || 1),
        jobs: retriedJobs,
        wastedMinutes: runFlakyMin,
        wastedUsd: round(runFlakyUsd, 4),
      });
    }

    // Aggregate step timings
    for (const job of jobs) {
      if (job.conclusion === "skipped") continue;
      const steps = job.steps || [];
      for (const step of steps) {
        const stepName = step.name || "Unnamed step";
        if (SYSTEM_STEPS.has(stepName)) continue;
        if (step.conclusion === "skipped") continue;
        const secs = durationSeconds(step.started_at, step.completed_at);
        if (secs <= 0) continue;

        const key = `${wfName} :: ${job.name || "job"} :: ${stepName}`;
        if (!stepMap.has(key)) {
          stepMap.set(key, {
            workflow: wfName,
            jobName: job.name || "job",
            stepName,
            executions: 0,
            failures: 0,
            durationsSec: [],
            totalSeconds: 0,
          });
        }
        const entry = stepMap.get(key);
        entry.executions++;
        if (step.conclusion === "failure") entry.failures++;
        entry.durationsSec.push(secs);
        entry.totalSeconds += secs;
      }
    }
  }

  // Detect overlapping runs on the same (workflow, branch) that were NOT cancelled
  let overlappingRunsCount = 0;
  let overlappingWastedMinutes = 0;
  let overlappingWastedUsd = 0;
  const overlappingWorkflows = new Map();

  for (const [, groupRuns] of runsByBranchWf.entries()) {
    if (groupRuns.length < 2) continue;
    const sorted = [...groupRuns]
      .map((r) => {
        const jobs = jobsByRun.get(r.id) || [];
        const jobStarts = jobs.map((j) => parseIsoMs(j.started_at)).filter((t) => t !== null);
        const jobEnds = jobs.map((j) => parseIsoMs(j.completed_at)).filter((t) => t !== null);
        // Prefer actual job execution interval over run.updated_at (which can be bumped hours later by retries/events)
        const start = jobStarts.length > 0 ? Math.min(...jobStarts) : parseIsoMs(r.run_started_at || r.created_at);
        const end = jobEnds.length > 0 ? Math.max(...jobEnds) : parseIsoMs(r.updated_at);
        return { run: r, start, end };
      })
      .filter((x) => x.start !== null && x.end !== null && x.end > x.start)
      .sort((a, b) => a.start - b.start);

    for (let i = 0; i < sorted.length - 1; i++) {
      const prev = sorted[i];
      const next = sorted[i + 1];
      // Next run started on a DIFFERENT commit on the same branch while prev was still running,
      // and prev was NOT cancelled!
      if (
        next.start < prev.end &&
        prev.run.head_sha !== next.run.head_sha &&
        prev.run.conclusion !== "cancelled"
      ) {
        overlappingRunsCount++;
        const wfName = prev.run.name || prev.run.path || "Workflow";
        const jobs = jobsByRun.get(prev.run.id) || [];
        let mins = 0;
        let usd = 0;
        for (const j of jobs) {
          const secs = durationSeconds(j.started_at, j.completed_at);
          const runner = classifyRunner(j.labels, j.runner_name);
          const bm = runner.hosted ? computeBilledMinutes(secs) : 0;
          mins += bm;
          usd += bm * getRatePerMinute(runner.tier, rates);
        }
        overlappingWastedMinutes += mins;
        overlappingWastedUsd += usd;
        if (!overlappingWorkflows.has(wfName)) {
          overlappingWorkflows.set(wfName, { workflow: wfName, overlaps: 0, wastedMinutes: 0, wastedUsd: 0 });
        }
        const ow = overlappingWorkflows.get(wfName);
        ow.overlaps++;
        ow.wastedMinutes += mins;
        ow.wastedUsd += usd;
      }
    }
  }

  const slowestSteps = [...stepMap.values()]
    .map((s) => ({
      workflow: s.workflow,
      jobName: s.jobName,
      stepName: s.stepName,
      executions: s.executions,
      p50Seconds: round(percentile(s.durationsSec, 50), 1),
      p95Seconds: round(percentile(s.durationsSec, 95), 1),
      totalMinutes: round(s.totalSeconds / 60, 2),
      failureRate: s.executions > 0 ? round(s.failures / s.executions, 4) : 0,
    }))
    .sort((a, b) => b.totalMinutes - a.totalMinutes)
    .slice(0, 12);

  return {
    slowestSteps,
    flakiness: {
      flakyRunsCount,
      wastedMinutes: flakyWastedMinutes,
      wastedUsd: round(flakyWastedUsd, 4),
      projectedMonthlyWastedUsd: round(flakyWastedUsd * monthlyFactor, 2),
      details: flakyDetails.sort((a, b) => b.wastedUsd - a.wastedUsd).slice(0, 10),
    },
    concurrencyOverlap: {
      overlappingRunsCount,
      wastedMinutes: overlappingWastedMinutes,
      wastedUsd: round(overlappingWastedUsd, 4),
      projectedMonthlyWastedUsd: round(overlappingWastedUsd * monthlyFactor, 2),
      workflows: [...overlappingWorkflows.values()]
        .map((w) => ({ ...w, wastedUsd: round(w.wastedUsd, 4) }))
        .sort((a, b) => b.wastedUsd - a.wastedUsd),
    },
  };
}
