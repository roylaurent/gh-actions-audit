/**
 * Snapshot Diff / Before-vs-After Savings Proof Engine.
 * Compares two `gh-actions-audit --format json` reports to quantify real ROI
 * after applying CI optimizations.
 */

import { formatBytes, formatDuration, formatMinutes, formatPct, formatUsd, round } from "../utils.mjs";

function delta(before, after) {
  const b = Number(before || 0);
  const a = Number(after || 0);
  const diff = a - b;
  const pct = b !== 0 ? diff / b : a === 0 ? 0 : 1;
  return { before: round(b, 4), after: round(a, 4), diff: round(diff, 4), pct: round(pct, 4) };
}

/**
 * Compares a baseline audit report against an after-optimization audit report.
 */
export function compareReports(beforeReport, afterReport) {
  const bSpend = beforeReport?.spend?.totals || {};
  const aSpend = afterReport?.spend?.totals || {};
  const bCache = beforeReport?.cache || {};
  const aCache = afterReport?.cache || {};
  const bRel = beforeReport?.reliability || {};
  const aRel = afterReport?.reliability || {};
  const bHealth = beforeReport?.health || { score: 0, grade: "N/A" };
  const aHealth = afterReport?.health || { score: 0, grade: "N/A" };
  const bQueue = beforeReport?.trends?.queue || {};
  const aQueue = afterReport?.trends?.queue || {};

  const monthlyCost = delta(bSpend.projectedMonthlyCostUsd, aSpend.projectedMonthlyCostUsd);
  const monthlyMinutes = delta(bSpend.projectedMonthlyBilledMinutes, aSpend.projectedMonthlyBilledMinutes);
  const roundingPct = delta((bSpend.roundingWastePct || 0) * 100, (aSpend.roundingWastePct || 0) * 100);
  const cachePct = delta((bCache.utilizationPct || 0) * 100, (aCache.utilizationPct || 0) * 100);
  const cacheBytes = delta(bCache.usageBytes, aCache.usageBytes);
  const writeOnlyBytes = delta(bCache.neverReused?.bytes, aCache.neverReused?.bytes);
  const flakyMinutes = delta(bRel.flakiness?.wastedMinutes, aRel.flakiness?.wastedMinutes);
  const queueP95 = delta(bQueue.p95Seconds, aQueue.p95Seconds);
  const healthScore = delta(bHealth.score, aHealth.score);
  const yamlFindings = delta(beforeReport?.yaml?.findings?.length, afterReport?.yaml?.findings?.length);

  const annualizedSavingsUsd = round(Math.max(0, -monthlyCost.diff) * 12, 2);
  const annualizedMinutesSaved = Math.round(Math.max(0, -monthlyMinutes.diff) * 12);

  return {
    beforeRepo: beforeReport?.meta?.repo || "unknown",
    afterRepo: afterReport?.meta?.repo || "unknown",
    beforeDate: beforeReport?.meta?.generatedAt || "",
    afterDate: afterReport?.meta?.generatedAt || "",
    isPrivate: Boolean(afterReport?.spend?.isPrivate ?? beforeReport?.spend?.isPrivate ?? true),
    beforeGrade: bHealth.grade,
    afterGrade: aHealth.grade,
    annualizedSavingsUsd,
    annualizedMinutesSaved,
    metrics: {
      healthScore,
      monthlyCost,
      monthlyMinutes,
      roundingPct,
      cachePct,
      cacheBytes,
      writeOnlyBytes,
      flakyMinutes,
      queueP95,
      yamlFindings,
    },
  };
}

export function renderCompareTerminal(cmp) {
  const m = cmp.metrics;
  const sign = (n, fmt) => (n > 0 ? `+${fmt(n)}` : n < 0 ? `-${fmt(Math.abs(n))}` : fmt(0));
  const lines = [
    "",
    `gh-actions-audit compare  •  ${cmp.afterRepo}`,
    `Before: ${cmp.beforeDate || "snapshot A"}   →   After: ${cmp.afterDate || "snapshot B"}`,
    "─".repeat(76),
    `  CI Health Score:      ${m.healthScore.before} (${cmp.beforeGrade})  →  ${m.healthScore.after} (${cmp.afterGrade})   (${m.healthScore.diff >= 0 ? "+" : ""}${m.healthScore.diff} pts)`,
    `  Projected Spend/mo:   ${formatUsd(m.monthlyCost.before)}  →  ${formatUsd(m.monthlyCost.after)}   (${sign(m.monthlyCost.diff, formatUsd)}, ${m.monthlyCost.pct >= 0 ? "+" : ""}${formatPct(m.monthlyCost.pct)})`,
    `  Billed Minutes/mo:    ${formatMinutes(m.monthlyMinutes.before)}  →  ${formatMinutes(m.monthlyMinutes.after)}   (${sign(m.monthlyMinutes.diff, formatMinutes)})`,
    `  Rounding Waste %:     ${round(m.roundingPct.before, 1)}%  →  ${round(m.roundingPct.after, 1)}%   (${m.roundingPct.diff >= 0 ? "+" : ""}${round(m.roundingPct.diff, 1)} pp)`,
    `  Cache Utilization:    ${formatBytes(m.cacheBytes.before)} (${round(m.cachePct.before, 1)}%)  →  ${formatBytes(m.cacheBytes.after)} (${round(m.cachePct.after, 1)}%)`,
    `  Write-Only Caches:    ${formatBytes(m.writeOnlyBytes.before)}  →  ${formatBytes(m.writeOnlyBytes.after)}`,
    `  Flaky Re-run Waste:   ${m.flakyMinutes.before}m  →  ${m.flakyMinutes.after}m`,
    `  Runner Queue p95:     ${formatDuration(m.queueP95.before)}  →  ${formatDuration(m.queueP95.after)}`,
    `  YAML Findings:        ${m.yamlFindings.before}  →  ${m.yamlFindings.after}`,
    "─".repeat(76),
    cmp.annualizedSavingsUsd > 0 || cmp.annualizedMinutesSaved > 0
      ? `  ✓ Verified Annualized Impact: ~${formatUsd(cmp.annualizedSavingsUsd)}/year & ~${formatMinutes(cmp.annualizedMinutesSaved)}/year saved!`
      : `  No net spend reduction detected between these two snapshots.`,
    "",
  ];
  return lines.join("\n");
}

export function renderCompareMarkdown(cmp) {
  const m = cmp.metrics;
  const pctStr = (p) => `${p >= 0 ? "+" : ""}${formatPct(p)}`;
  const lines = [
    `# GitHub Actions Optimization Proof — \`${cmp.afterRepo}\``,
    "",
    cmp.annualizedSavingsUsd > 0 || cmp.annualizedMinutesSaved > 0
      ? `> **Verified Impact:** Saving **${formatUsd(Math.max(0, -m.monthlyCost.diff))}/mo** (**${formatUsd(cmp.annualizedSavingsUsd)}/year**) and **${formatMinutes(Math.max(0, -m.monthlyMinutes.diff))}/mo** · CI Health Score **${m.healthScore.before} (${cmp.beforeGrade}) → ${m.healthScore.after} (${cmp.afterGrade})**`
      : `> Comparison of snapshot \`${cmp.beforeDate}\` vs \`${cmp.afterDate}\`.`,
    "",
    "| Metric | Before | After | Delta |",
    "| :--- | ---: | ---: | ---: |",
    `| **CI Health Score** | ${m.healthScore.before} (${cmp.beforeGrade}) | **${m.healthScore.after} (${cmp.afterGrade})** | ${m.healthScore.diff >= 0 ? "+" : ""}${m.healthScore.diff} pts |`,
    `| **Projected Spend / mo** | ${formatUsd(m.monthlyCost.before)} | **${formatUsd(m.monthlyCost.after)}** | ${pctStr(m.monthlyCost.pct)} |`,
    `| **Billed Minutes / mo** | ${formatMinutes(m.monthlyMinutes.before)} | **${formatMinutes(m.monthlyMinutes.after)}** | ${pctStr(m.monthlyMinutes.pct)} |`,
    `| **Rounding Waste %** | ${round(m.roundingPct.before, 1)}% | **${round(m.roundingPct.after, 1)}%** | ${m.roundingPct.diff >= 0 ? "+" : ""}${round(m.roundingPct.diff, 1)} pp |`,
    `| **Cache Storage** | ${formatBytes(m.cacheBytes.before)} (${round(m.cachePct.before, 1)}%) | **${formatBytes(m.cacheBytes.after)} (${round(m.cachePct.after, 1)}%)** | ${m.cachePct.diff >= 0 ? "+" : ""}${round(m.cachePct.diff, 1)} pp |`,
    `| **Write-Only Caches** | ${formatBytes(m.writeOnlyBytes.before)} | **${formatBytes(m.writeOnlyBytes.after)}** | — |`,
    `| **Flaky Re-run Waste** | ${m.flakyMinutes.before}m | **${m.flakyMinutes.after}m** | ${m.flakyMinutes.diff >= 0 ? "+" : ""}${m.flakyMinutes.diff}m |`,
    `| **YAML Static Findings** | ${m.yamlFindings.before} | **${m.yamlFindings.after}** | ${m.yamlFindings.diff >= 0 ? "+" : ""}${m.yamlFindings.diff} |`,
    "",
  ];
  return lines.join("\n");
}
