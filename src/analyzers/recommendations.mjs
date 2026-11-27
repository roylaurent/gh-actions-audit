/**
 * Cross-Correlated Recommendation Engine.
 * Combines live telemetry (spend, billing rounding, caches, flakiness, concurrency)
 * with static YAML workflow analysis into prioritized, quantified fixes.
 */

import { formatBytes, formatPct, formatUsd, round } from "../utils.mjs";

/**
 * Generates prioritized optimization recommendations with estimated monthly savings.
 *
 * @param {{
 *   spend: ReturnType<import("./spend.mjs").analyzeSpend>,
 *   cache: ReturnType<import("./cache.mjs").analyzeCaches>,
 *   reliability: ReturnType<import("./steps.mjs").analyzeStepsAndReliability>,
 *   yaml: ReturnType<import("./yaml.mjs").analyzeWorkflowFiles>
 * }} analysis
 */
export function buildRecommendations({ spend, cache, reliability, yaml, artifacts = null }) {
  const recs = [];
  const monthlyFactor = spend.monthlyFactor || 1;

  // 0. Duplicate push + pull_request trigger (instant ~50% CI bill cut!)
  const dupTriggerFindings = yaml.findings.filter((f) => f.ruleId === "duplicate-push-pr-trigger");
  if (dupTriggerFindings.length > 0) {
    const estUsd = round(spend.totals.projectedMonthlyCostUsd * 0.35, 2);
    const estMin = Math.round(spend.totals.projectedMonthlyBilledMinutes * 0.35);
    recs.push({
      id: "fix-duplicate-push-pr-trigger",
      category: "Trigger Optimization",
      priority: "high",
      effort: "low",
      title: `Eliminate duplicate \`push\` + \`pull_request\` double-runs in ${dupTriggerFindings.map((f) => `\`${f.file}\``).join(", ")}`,
      impact: "Unfiltered `push` combined with `pull_request` executes the entire CI pipeline TWICE for every commit on a PR branch. Scoping `push` to `branches: [main]` immediately cuts redundant runs in half.",
      estimatedMonthlySavingsUsd: estUsd,
      estimatedMonthlySavingsMinutes: estMin,
      yamlSnippet: dupTriggerFindings[0].yamlFix,
    });
  }

  // 1. Billing-rounding optimization: fragmented short jobs / boundary offenders
  if (spend.roundingOffenders.length > 0 && spend.totals.projectedMonthlyRoundingWasteUsd > 0.25) {
    const topNames = spend.roundingOffenders
      .slice(0, 3)
      .map((j) => `\`${j.jobName}\` (avg ${j.avgSeconds}s, ${formatPct(j.roundingWasteRatio)} rounding waste)`)
      .join(", ");

    // Realistic savings from merging tiny jobs or trimming boundary-crossing jobs: ~55% of rounding waste
    const estUsd = round(spend.totals.projectedMonthlyRoundingWasteUsd * 0.55, 2);
    const estMin = Math.round(spend.totals.roundingWasteMinutes * monthlyFactor * 0.55);

    recs.push({
      id: "merge-short-jobs",
      category: "Billing Rounding",
      priority: estUsd >= 10 || spend.totals.roundingWastePct >= 0.3 ? "high" : "medium",
      effort: "low",
      title: `Merge fragmented short jobs to stop paying per-job 1-minute rounding`,
      impact: `GitHub rounds every job UP to a whole minute (${formatPct(spend.totals.roundingWastePct)} of billed minutes is rounding waste). Top offenders: ${topNames}.`,
      estimatedMonthlySavingsUsd: estUsd,
      estimatedMonthlySavingsMinutes: estMin,
      yamlSnippet: [
        "# Combine fast lint/typecheck/format jobs into 1 job to avoid paying 3x 1-min minimums:",
        "jobs:",
        "  quality:",
        "    runs-on: ubuntu-slim  # $0.002/min (67% cheaper than ubuntu-latest)",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - run: npm run lint && npm run typecheck && npm run format:check",
      ].join("\n"),
    });
  }

  // 2. macOS / expensive runner optimization
  const macosRunner = spend.runners.find((r) => r.tier.startsWith("macos"));
  if (macosRunner && macosRunner.shareOfCost >= 0.35 && macosRunner.monthlyCostUsd >= 5) {
    const estUsd = round(macosRunner.monthlyCostUsd * 0.5, 2);
    recs.push({
      id: "reduce-macos-usage",
      category: "Runner Tier",
      priority: "high",
      effort: "medium",
      title: `macOS runners account for ${formatPct(macosRunner.shareOfCost)} of total CI spend`,
      impact: `macOS costs $0.062+/min (10.3x Linux x64, 31x ubuntu-slim). Run Linux-compatible tests on Ubuntu and gate macOS jobs to main/release branches or macOS-specific file paths.`,
      estimatedMonthlySavingsUsd: estUsd,
      estimatedMonthlySavingsMinutes: 0,
      yamlSnippet: [
        "jobs:",
        "  macos-test:",
        "    if: github.ref == 'refs/heads/main' || contains(github.event.pull_request.labels.*.name, 'test-macos')",
        "    runs-on: macos-latest",
      ].join("\n"),
    });
  }

  // 3. Ubuntu-slim opportunity for lightweight Linux jobs
  const linuxStandard = spend.runners.find((r) => r.tier === "linux");
  const lightLinuxJobs = spend.jobSummaries.filter(
    (j) =>
      j.runnerTier === "linux" &&
      j.avgSeconds <= 90 &&
      /\b(lint|format|check|docs|label|comment|triage|spell|markdown|verify)\b/i.test(j.jobName)
  );
  if (linuxStandard && lightLinuxJobs.length > 0) {
    const lightMonthlyUsd = lightLinuxJobs.reduce((s, j) => s + j.monthlyCostUsd, 0);
    const estUsd = round(lightMonthlyUsd * (1 - 0.002 / 0.006), 2);
    recs.push({
      id: "adopt-ubuntu-slim",
      category: "Runner Tier",
      priority: estUsd >= 5 ? "medium" : "low",
      effort: "low",
      title: `Switch ${lightLinuxJobs.length} lightweight Linux job(s) from \`ubuntu-latest\` to \`ubuntu-slim\``,
      impact: `Jobs like ${lightLinuxJobs.slice(0, 3).map((j) => `\`${j.jobName}\``).join(", ")} can use 1-core \`ubuntu-slim\` ($0.002/min vs $0.006/min — 67% cheaper).`,
      estimatedMonthlySavingsUsd: estUsd,
      estimatedMonthlySavingsMinutes: 0,
      yamlSnippet: `runs-on: ubuntu-slim  # 67% cheaper for lint/label/API/lightweight checks`,
    });
  }

  // 4. Cache eviction thrashing / volatile cache keys
  if (cache.available && cache.thrashing.detected) {
    const worstPrefixes = cache.prefixes
      .filter((p) => p.neverReusedCount >= 2 || p.shareOfBytes >= 0.25)
      .slice(0, 3)
      .map((p) => `\`${p.prefix}\` (${formatBytes(p.bytes)}, ${p.count} entries)`)
      .join(", ");

    // Cache misses typically waste 15-25% of CI execution time on dependency reinstalls/rebuilds
    const estUsd = round(spend.totals.projectedMonthlyCostUsd * 0.20, 2);
    const estMin = Math.round(spend.totals.projectedMonthlyBilledMinutes * 0.20);

    recs.push({
      id: "fix-cache-thrashing",
      category: "Cache Health",
      priority: cache.thrashing.severity === "high" ? "high" : "medium",
      effort: "low",
      title: `Fix GitHub Actions cache eviction thrashing (${formatPct(cache.utilizationPct)} of 10 GB cap used)`,
      impact: `${cache.thrashing.reasons[0]}${worstPrefixes ? ` Biggest consumers: ${worstPrefixes}.` : ""}`,
      estimatedMonthlySavingsUsd: estUsd,
      estimatedMonthlySavingsMinutes: estMin,
      yamlSnippet: [
        "# 1. Key caches strictly on lockfile hashes (NEVER github.sha or run_id):",
        "- uses: actions/cache@v4",
        "  with:",
        "    path: ~/.npm",
        "    key: ${{ runner.os }}-npm-${{ hashFiles('**/package-lock.json') }}",
        "    restore-keys: ${{ runner.os }}-npm-",
        "",
        "# 2. Auto-clean PR caches on pull_request closed, or run:",
        "#    gh-actions-audit prune-caches --dry-run",
      ].join("\n"),
    });
  } else if (cache.available && cache.neverReused.count >= 5 && cache.neverReused.shareOfBytes >= 0.30) {
    recs.push({
      id: "fix-write-only-caches",
      category: "Cache Health",
      priority: "medium",
      effort: "low",
      title: `Eliminate write-only caches (${cache.neverReused.count} entries / ${formatBytes(cache.neverReused.bytes)} never reused)`,
      impact: `${formatPct(cache.neverReused.shareOfBytes)} of stored caches were written and never hit again, wasting save/upload time and storage quota.`,
      estimatedMonthlySavingsUsd: round(spend.totals.projectedMonthlyCostUsd * 0.10, 2),
      estimatedMonthlySavingsMinutes: Math.round(spend.totals.projectedMonthlyBilledMinutes * 0.10),
      yamlSnippet: `key: \${{ runner.os }}-deps-\${{ hashFiles('**/lockfile*') }}\nrestore-keys: \${{ runner.os }}-deps-`,
    });
  }

  // 5. Missing concurrency cancellation (live overlaps OR static YAML)
  const missingConcFindings = yaml.findings.filter((f) => f.ruleId === "missing-concurrency");
  if (reliability.concurrencyOverlap.overlappingRunsCount > 0 || missingConcFindings.length > 0) {
    const liveUsd = reliability.concurrencyOverlap.projectedMonthlyWastedUsd;
    const estUsd = liveUsd > 0 ? liveUsd : round(spend.totals.projectedMonthlyCostUsd * 0.12, 2);
    const estMin =
      reliability.concurrencyOverlap.wastedMinutes > 0
        ? Math.round(reliability.concurrencyOverlap.wastedMinutes * monthlyFactor)
        : Math.round(spend.totals.projectedMonthlyBilledMinutes * 0.12);

    const wfNames = missingConcFindings.slice(0, 3).map((f) => `\`${f.file}\``).join(", ");
    recs.push({
      id: "add-concurrency-cancel",
      category: "Workflow Concurrency",
      priority: "high",
      effort: "low",
      title: `Cancel superseded PR/branch runs with \`concurrency: cancel-in-progress: true\``,
      impact:
        reliability.concurrencyOverlap.overlappingRunsCount > 0
          ? `Detected ${reliability.concurrencyOverlap.overlappingRunsCount} overlapping run(s) burning ${reliability.concurrencyOverlap.wastedMinutes}m (${formatUsd(reliability.concurrencyOverlap.wastedUsd)}) on stale commits.${wfNames ? ` Affected files: ${wfNames}.` : ""}`
          : `${missingConcFindings.length} workflow(s) (${wfNames}) lack \`cancel-in-progress: true\`, letting old commits run to completion after new pushes.`,
      estimatedMonthlySavingsUsd: estUsd,
      estimatedMonthlySavingsMinutes: estMin,
      yamlSnippet: [
        "concurrency:",
        "  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}",
        "  cancel-in-progress: true",
      ].join("\n"),
    });
  }

  // 6. Flaky re-runs burning CI minutes
  if (reliability.flakiness.flakyRunsCount > 0) {
    recs.push({
      id: "quarantine-flaky-jobs",
      category: "Reliability & Flakiness",
      priority: reliability.flakiness.projectedMonthlyWastedUsd >= 5 || reliability.flakiness.flakyRunsCount >= 3 ? "high" : "medium",
      effort: "medium",
      title: `Quarantine flaky jobs (${reliability.flakiness.flakyRunsCount} retried run(s) burned ${reliability.flakiness.wastedMinutes}m)`,
      impact: `Re-running entire workflows for 1 flaky test wastes developer wait time and ~${formatUsd(reliability.flakiness.projectedMonthlyWastedUsd)}/mo. Use test-level retries instead of whole-job re-runs.`,
      estimatedMonthlySavingsUsd: reliability.flakiness.projectedMonthlyWastedUsd,
      estimatedMonthlySavingsMinutes: Math.round(reliability.flakiness.wastedMinutes * monthlyFactor),
      yamlSnippet: [
        "# Retry individual flaky tests in-process instead of re-running the entire CI job:",
        "# Vitest/Jest: --retry 2   |   Playwright: --retries=2   |   Pytest: pytest-rerunfailures",
      ].join("\n"),
    });
  }

  // 7. Static YAML findings that weren't already rolled up above (volatile keys, setup without cache, macOS lint, timeouts)
  const volatileKeys = yaml.findings.filter((f) => f.ruleId === "volatile-cache-key");
  if (volatileKeys.length > 0 && !recs.some((r) => r.id === "fix-cache-thrashing")) {
    recs.push({
      id: "yaml-volatile-cache-key",
      category: "YAML Static Audit",
      priority: "high",
      effort: "low",
      title: `Remove \`github.sha\` / \`run_id\` from cache key in ${volatileKeys.map((f) => `\`${f.file}\``).join(", ")}`,
      impact: volatileKeys[0].detail,
      estimatedMonthlySavingsUsd: round(spend.totals.projectedMonthlyCostUsd * 0.15, 2),
      estimatedMonthlySavingsMinutes: Math.round(spend.totals.projectedMonthlyBilledMinutes * 0.15),
      yamlSnippet: volatileKeys[0].yamlFix,
    });
  }

  const setupNoCache = yaml.findings.filter((f) => f.ruleId === "setup-without-cache");
  if (setupNoCache.length > 0) {
    recs.push({
      id: "enable-setup-cache",
      category: "YAML Static Audit",
      priority: "medium",
      effort: "low",
      title: `Enable built-in dependency caching on ${setupNoCache.length} \`setup-*\` step(s)`,
      impact: `Found uncached setup actions in ${[...new Set(setupNoCache.map((f) => `\`${f.file}\``))].join(", ")}. One line enables automatic lockfile-hashed caching.`,
      estimatedMonthlySavingsUsd: round(spend.totals.projectedMonthlyCostUsd * 0.12, 2),
      estimatedMonthlySavingsMinutes: Math.round(spend.totals.projectedMonthlyBilledMinutes * 0.12),
      yamlSnippet: setupNoCache[0].yamlFix,
    });
  }

  const overprovisioned = yaml.findings.filter((f) => f.ruleId === "overprovisioned-os-runner");
  if (overprovisioned.length > 0) {
    recs.push({
      id: "yaml-overprovisioned-runner",
      category: "YAML Static Audit",
      priority: "high",
      effort: "low",
      title: `Move OS-agnostic job \`${overprovisioned[0].jobId}\` off expensive runner`,
      impact: overprovisioned[0].detail,
      estimatedMonthlySavingsUsd: round(spend.totals.projectedMonthlyCostUsd * 0.15, 2),
      estimatedMonthlySavingsMinutes: 0,
      yamlSnippet: overprovisioned[0].yamlFix,
    });
  }

  const dockerNoCache = yaml.findings.filter((f) => f.ruleId === "docker-no-build-cache");
  if (dockerNoCache.length > 0) {
    recs.push({
      id: "enable-docker-gha-cache",
      category: "Build Caching",
      priority: "medium",
      effort: "low",
      title: `Enable BuildKit GHA layer caching on ${dockerNoCache.length} Docker build step(s)`,
      impact: dockerNoCache[0].detail,
      estimatedMonthlySavingsUsd: round(spend.totals.projectedMonthlyCostUsd * 0.12, 2),
      estimatedMonthlySavingsMinutes: Math.round(spend.totals.projectedMonthlyBilledMinutes * 0.12),
      yamlSnippet: dockerNoCache[0].yamlFix,
    });
  }

  const artifactRetentionFindings = yaml.findings.filter((f) => f.ruleId === "artifact-default-retention");
  if (
    artifactRetentionFindings.length > 0 ||
    (artifacts?.available && artifacts.longRetentionCount >= 3 && artifacts.longRetentionBytes >= 250 * 1024 * 1024)
  ) {
    const estStorageSavings = artifacts?.available
      ? round(artifacts.estimatedMonthlyStorageUsd * 0.85, 2)
      : 0;
    recs.push({
      id: "trim-artifact-retention",
      category: "Artifact Storage",
      priority: artifacts?.totalBytes >= 2 * 1024 ** 3 ? "high" : "medium",
      effort: "low",
      title: `Lower artifact retention from 90 days to 7 days${artifacts?.available ? ` (${formatBytes(artifacts.longRetentionBytes)} long-lived)` : ""}`,
      impact: "GitHub Actions keeps uploaded artifacts for 90 days by default, silently accumulating paid storage. Setting `retention-days: 7` reduces artifact storage usage by ~92%.",
      estimatedMonthlySavingsUsd: estStorageSavings,
      estimatedMonthlySavingsMinutes: 0,
      yamlSnippet: artifactRetentionFindings[0]?.yamlFix || "- uses: actions/upload-artifact@v4\n  with:\n    retention-days: 7",
    });
  }

  const missingTimeouts = yaml.findings.filter((f) => f.ruleId === "missing-timeout");
  if (missingTimeouts.length > 0) {
    recs.push({
      id: "add-timeout-minutes",
      category: "Cost Guardrail",
      priority: "low",
      effort: "low",
      title: `Set \`timeout-minutes\` on ${missingTimeouts.length} job(s) to prevent 6-hour runaway bills`,
      impact: `Default GitHub Actions timeout is 360 minutes. Adding \`timeout-minutes: 15\` caps worst-case hung-runner spend by 95%.`,
      estimatedMonthlySavingsUsd: 0,
      estimatedMonthlySavingsMinutes: 0,
      yamlSnippet: missingTimeouts[0].yamlFix,
    });
  }

  // Sort by priority weight, then estimated monthly USD savings
  const weight = { high: 3, medium: 2, low: 1 };
  recs.sort(
    (a, b) =>
      (weight[b.priority] || 0) - (weight[a.priority] || 0) ||
      b.estimatedMonthlySavingsUsd - a.estimatedMonthlySavingsUsd ||
      b.estimatedMonthlySavingsMinutes - a.estimatedMonthlySavingsMinutes
  );

  // Cap total projected savings realistically at 75% of current monthly spend so recommendations don't double-count >100%
  const rawSavingsUsd = recs.reduce((s, r) => s + r.estimatedMonthlySavingsUsd, 0);
  const rawSavingsMin = recs.reduce((s, r) => s + r.estimatedMonthlySavingsMinutes, 0);
  const cappedSavingsUsd = round(Math.min(rawSavingsUsd, spend.totals.projectedMonthlyCostUsd * 0.75), 2);
  const cappedSavingsMin = Math.min(
    rawSavingsMin,
    Math.round(spend.totals.projectedMonthlyBilledMinutes * 0.75)
  );

  return {
    items: recs,
    summary: {
      count: recs.length,
      highPriorityCount: recs.filter((r) => r.priority === "high").length,
      estimatedMonthlySavingsUsd: cappedSavingsUsd,
      estimatedMonthlySavingsMinutes: cappedSavingsMin,
      estimatedSavingsPct:
        spend.totals.projectedMonthlyCostUsd > 0
          ? round(cappedSavingsUsd / spend.totals.projectedMonthlyCostUsd, 4)
          : 0,
    },
  };
}
