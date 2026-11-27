/**
 * GitHub-Flavored Markdown Reporter.
 * Designed for GITHUB_STEP_SUMMARY, PR comments, and weekly audit issues.
 */

import { formatBytes, formatDuration, formatMinutes, formatPct, formatRate, formatUsd } from "../utils.mjs";

function mdEscape(s) {
  return String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/**
 * Renders a GitHub-Flavored Markdown audit report.
 * @param {any} report
 */
export function renderMarkdownReport(report) {
  const { meta, health, spend, cache, artifacts, trends, reliability, yaml, recommendations, warnings = [] } = report;
  const lines = [];
  const push = (s = "") => lines.push(s);

  push(`# GitHub Actions Cache & Spend Audit — \`${meta.repo}\``);
  push();
  push(
    `> ${health ? `**CI Health Score:** **${health.score}/100 (Grade ${health.grade})** · ` : ""}**Window:** Last ${spend.windowDaysRequested} days (effective ${spend.effectiveWindowDays}d) · ` +
      `**Sample:** ${spend.totals.runs} runs / ${spend.totals.jobs} jobs · ` +
      `**Visibility:** ${spend.isPrivate ? "Private" : "Public (standard runners free)"} · ` +
      `**Pricing:** \`${meta.pricingProfile}\``
  );
  push();

  if (warnings.length > 0) {
    for (const w of warnings) {
      push(`> [!WARNING]\n> ${w}`);
      push();
    }
  }

  // Executive KPIs Table
  push("## Executive Summary");
  push();
  push("| Metric | Value | Notes |");
  push("| :--- | ---: | :--- |");
  push(
    `| **${spend.isPrivate ? "Estimated Spend" : "Compute Value"} (Window)** | **${formatUsd(spend.totals.totalCostUsd)}** | Projected **${formatUsd(spend.totals.projectedMonthlyCostUsd)}/mo** (${formatMinutes(spend.totals.projectedMonthlyBilledMinutes)}/mo billed) |`
  );
  push(
    `| **Billing Rounding Waste** | **${formatPct(spend.totals.roundingWastePct)}** | ${formatMinutes(spend.totals.actualHostedMinutes)} actual → ${formatMinutes(spend.totals.billedMinutes)} billed (~**${formatUsd(spend.totals.projectedMonthlyRoundingWasteUsd)}/mo** lost to per-job 1m ceiling) |`
  );
  push(
    `| **Failed & Cancelled Runs** | **${formatUsd(spend.totals.failedCostUsd + spend.totals.cancelledCostUsd)}** | ${formatMinutes(spend.totals.failedBilledMinutes)} failed · ${formatMinutes(spend.totals.cancelledBilledMinutes)} cancelled |`
  );
  if (cache.available) {
    const status = cache.thrashing.detected ? `⚠️ ${cache.thrashing.severity.toUpperCase()} thrashing risk` : "✅ Healthy";
    push(
      `| **Cache Cap Utilization** | **${formatBytes(cache.usageBytes)} / ${formatBytes(cache.limitBytes)} (${formatPct(cache.utilizationPct)})** | ${cache.activeCount} active entries · ${status} |`
    );
  }
  if (trends?.queue?.sampledJobs > 0) {
    push(
      `| **Runner Queue Delay (p95)** | **${formatDuration(trends.queue.p95Seconds)}** | p50: ${formatDuration(trends.queue.p50Seconds)} · ${formatMinutes(trends.queue.totalWaitMinutes)} total developer wait |`
    );
  }
  if (artifacts?.available && artifacts.activeCount > 0) {
    push(
      `| **Artifact Storage** | **${formatBytes(artifacts.totalBytes)}** | ${artifacts.activeCount} active artifacts (${artifacts.longRetentionCount} kept >14d) |`
    );
  }
  push(
    `| **Estimated Monthly Savings** | **${spend.isPrivate ? `~${formatUsd(recommendations.summary.estimatedMonthlySavingsUsd)}/mo` : `~${formatMinutes(recommendations.summary.estimatedMonthlySavingsMinutes)}/mo`}** | ~${formatPct(recommendations.summary.estimatedSavingsPct)} reduction (${spend.isPrivate ? `~${formatMinutes(recommendations.summary.estimatedMonthlySavingsMinutes)}/mo` : `~${formatUsd(recommendations.summary.estimatedMonthlySavingsUsd)}/mo compute value`}) across ${recommendations.summary.count} recommendations |`
  );
  push();

  // Workflows Table
  if (spend.workflows.length > 0) {
    push("## Spend by Workflow");
    push();
    push("| Workflow | Runs | Jobs | Actual | Billed | Rounding Waste | Window Spend | Projected $/mo |");
    push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const w of spend.workflows.slice(0, 15)) {
      push(
        `| ${mdEscape(w.workflow)} | ${w.runs} | ${w.jobs} | ${formatMinutes(w.actualMinutes)} | ${formatMinutes(w.billedMinutes)} | ${formatPct(w.roundingWastePct)} | ${formatUsd(w.costUsd)} | **${formatUsd(w.monthlyCostUsd)}** |`
      );
    }
    push();
  }

  // Runner Tiers
  if (spend.runners.length > 0) {
    push("## Runner Tier Breakdown");
    push();
    push("| Runner Tier | Rate / min | Jobs | Actual | Billed | Projected $/mo | Cost Share |");
    push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const r of spend.runners) {
      push(
        `| \`${r.tier}\` | ${r.hosted ? formatRate(r.ratePerMin) : "self-hosted"} | ${r.jobs} | ${formatMinutes(r.actualMinutes)} | ${r.hosted ? formatMinutes(r.billedMinutes) : "-"} | ${formatUsd(r.monthlyCostUsd)} | ${formatPct(r.shareOfCost)} |`
      );
    }
    push();
  }

  // Rounding Offenders
  if (spend.roundingOffenders.length > 0) {
    push("## Top Billing-Rounding Offenders");
    push();
    push("| Workflow / Job | Runner | Executions | Avg Runtime | Billed | Rounding Waste % | Waste $/mo |");
    push("| :--- | :--- | ---: | ---: | ---: | ---: | ---: |");
    for (const j of spend.roundingOffenders.slice(0, 10)) {
      push(
        `| ${mdEscape(`${j.workflow} / ${j.jobName}`)} | \`${j.runnerTier}\` | ${j.executions} | ${formatDuration(j.avgSeconds)} | ${j.totalBilledMin}m | ${formatPct(j.roundingWasteRatio)} | **${formatUsd(j.monthlyRoundingWasteUsd)}** |`
      );
    }
    push();
  }

  // Cache Diagnostics
  push("## Actions Cache Health & Eviction Thrashing");
  push();
  if (!cache.available) {
    push("_Cache API not accessible (requires `actions:read` or `repo` token scope)._");
    push();
  } else {
    if (cache.thrashing.reasons.length > 0) {
      for (const r of cache.thrashing.reasons) {
        push(`- ⚠️ ${r}`);
      }
      push();
    }
    push(
      `- **Write-only (never reused):** ${cache.neverReused.count} entries (${formatBytes(cache.neverReused.bytes)}, ${formatPct(cache.neverReused.shareOfBytes)} of storage)`
    );
    push(
      `- **Stale (≥ 5 days idle):** ${cache.staleEntries.count} entries (${formatBytes(cache.staleEntries.bytes)})`
    );
    push(
      `- **Non-default branch caches:** ${cache.prBranchBloat.count} entries (${formatBytes(cache.prBranchBloat.bytes)}, ${formatPct(cache.prBranchBloat.shareOfBytes)})`
    );
    if (cache.logHitRate.sampledJobs > 0) {
      const lr = cache.logHitRate;
      push(
        `- **Empirical Log Hit Rate** (${lr.sampledJobs} sampled jobs, ${lr.totalLookups} lookups): **${lr.hitRate !== null ? formatPct(lr.hitRate) : "n/a"}** (exact: ${lr.exactHits}, prefix restore: ${lr.prefixRestores}, miss: ${lr.misses})`
      );
    }
    push();

    if (cache.prefixes.length > 0) {
      push("| Cache Key Prefix | Entries | Size | Share | Reuse Rate | Write-Only |");
      push("| :--- | ---: | ---: | ---: | ---: | ---: |");
      for (const p of cache.prefixes.slice(0, 12)) {
        push(
          `| \`${mdEscape(p.prefix)}\` | ${p.count} | ${formatBytes(p.bytes)} | ${formatPct(p.shareOfBytes)} | ${p.reuseRate !== null ? formatPct(p.reuseRate) : "n/a"} | ${p.neverReusedCount} |`
        );
      }
      push();
    }
  }

  // Bottlenecks & Reliability
  push("## Bottlenecks, Flakiness & Concurrency");
  push();
  push(
    `- **Flaky re-runs:** ${reliability.flakiness.flakyRunsCount} retried run(s), burning **${reliability.flakiness.wastedMinutes}m** (~${formatUsd(reliability.flakiness.projectedMonthlyWastedUsd)}/mo)`
  );
  push(
    `- **Overlapping uncancelled runs:** ${reliability.concurrencyOverlap.overlappingRunsCount} run(s), burning **${reliability.concurrencyOverlap.wastedMinutes}m** (~${formatUsd(reliability.concurrencyOverlap.projectedMonthlyWastedUsd)}/mo)`
  );
  push();

  if (reliability.slowestSteps.length > 0) {
    push("| Job › Step | Runs | p50 | p95 | Total Time | Failure Rate |");
    push("| :--- | ---: | ---: | ---: | ---: | ---: |");
    for (const s of reliability.slowestSteps.slice(0, 10)) {
      push(
        `| ${mdEscape(`${s.jobName} › ${s.stepName}`)} | ${s.executions} | ${formatDuration(s.p50Seconds)} | ${formatDuration(s.p95Seconds)} | ${formatMinutes(s.totalMinutes)} | ${formatPct(s.failureRate)} |`
      );
    }
    push();
  }

  // Prioritized Recommendations
  push("## Prioritized Optimization Plan");
  push();
  if (recommendations.items.length === 0) {
    push("✅ No major spend or cache optimization issues detected.");
  } else {
    recommendations.items.forEach((rec, idx) => {
      const savings =
        rec.estimatedMonthlySavingsUsd > 0
          ? ` — Est. **~${formatUsd(rec.estimatedMonthlySavingsUsd)}/mo**` +
            (rec.estimatedMonthlySavingsMinutes > 0
              ? ` (~${formatMinutes(rec.estimatedMonthlySavingsMinutes)}/mo)`
              : "")
          : "";
      push(`### ${idx + 1}. \`[${rec.priority.toUpperCase()}]\` ${rec.title}${savings}`);
      push();
      push(rec.impact);
      if (rec.yamlSnippet) {
        push();
        push("<details>");
        push("<summary>Suggested YAML Fix</summary>");
        push();
        push("```yaml");
        push(rec.yamlSnippet);
        push("```");
        push("</details>");
      }
      push();
    });
  }

  // Static YAML findings summary
  if (yaml.scannedFiles > 0 && yaml.findings.length > 0) {
    push(`## Workflow YAML Static Findings (${yaml.scannedFiles} file(s) scanned)`);
    push();
    push("| Severity | Location | Finding |");
    push("| :--- | :--- | :--- |");
    for (const f of yaml.findings) {
      push(`| \`${f.severity.toUpperCase()}\` | \`${mdEscape(f.file)}:${f.line}\` | ${mdEscape(f.title)} |`);
    }
    push();
  }

  push("---");
  push(`_Generated by \`gh-actions-audit\` v${meta.version} · Zero external infrastructure_`);
  push();

  return lines.join("\n");
}
