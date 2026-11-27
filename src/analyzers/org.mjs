/**
 * Organization-Wide Multi-Repo GitHub Actions FinOps Auditor (`gh-actions-audit org <org>`).
 * Ranks an organization's most active repositories by CI spend, rounding tax,
 * cache eviction risk, and CI Health Score.
 */

import { formatBytes, formatMinutes, formatPct, formatUsd, round, truncate } from "../utils.mjs";

/**
 * Deterministic demo org dataset for `gh-actions-audit org --demo`.
 */
export function buildDemoOrgReport() {
  const repos = [
    {
      repo: "acme/mobile-ios-sdk",
      isPrivate: true,
      runs: 64,
      jobs: 192,
      healthScore: 41,
      grade: "F",
      monthlyCostUsd: 312.4,
      monthlyBilledMinutes: 5620,
      roundingWastePct: 0.24,
      cacheUtilizationPct: 0.94,
      cacheUsageBytes: Math.round(9.4 * 1024 ** 3),
      cacheThrashing: true,
      estimatedMonthlySavingsUsd: 168.5,
      topIssue: "macOS runners account for 89% of spend + 94% cache cap thrashing",
    },
    {
      repo: "acme/cloud-platform",
      isPrivate: true,
      runs: 118,
      jobs: 472,
      healthScore: 46,
      grade: "D",
      monthlyCostUsd: 148.2,
      monthlyBilledMinutes: 14200,
      roundingWastePct: 0.34,
      cacheUtilizationPct: 0.919,
      cacheUsageBytes: Math.round(9.19 * 1024 ** 3),
      cacheThrashing: true,
      estimatedMonthlySavingsUsd: 92.4,
      topIssue: "Volatile github.sha cache key (5.4 GB write-only) + 34% rounding tax",
    },
    {
      repo: "acme/ml-inference",
      isPrivate: true,
      runs: 42,
      jobs: 126,
      healthScore: 63,
      grade: "C",
      monthlyCostUsd: 89.6,
      monthlyBilledMinutes: 4100,
      roundingWastePct: 0.14,
      cacheUtilizationPct: 0.78,
      cacheUsageBytes: Math.round(7.8 * 1024 ** 3),
      cacheThrashing: true,
      estimatedMonthlySavingsUsd: 38.2,
      topIssue: "Docker builds missing BuildKit GHA layer cache + 90d artifact retention",
    },
    {
      repo: "acme/web-frontend",
      isPrivate: true,
      runs: 95,
      jobs: 380,
      healthScore: 68,
      grade: "C+",
      monthlyCostUsd: 54.8,
      monthlyBilledMinutes: 9130,
      roundingWastePct: 0.41,
      cacheUtilizationPct: 0.62,
      cacheUsageBytes: Math.round(6.2 * 1024 ** 3),
      cacheThrashing: false,
      estimatedMonthlySavingsUsd: 29.1,
      topIssue: "Duplicate push + pull_request trigger running CI 2x on PR commits",
    },
    {
      repo: "acme/design-system",
      isPrivate: false,
      runs: 31,
      jobs: 93,
      healthScore: 84,
      grade: "B+",
      monthlyCostUsd: 11.2,
      monthlyBilledMinutes: 1860,
      roundingWastePct: 0.22,
      cacheUtilizationPct: 0.31,
      cacheUsageBytes: Math.round(3.1 * 1024 ** 3),
      cacheThrashing: false,
      estimatedMonthlySavingsUsd: 3.4,
      topIssue: "Missing timeout-minutes on Storybook build job",
    },
    {
      repo: "acme/docs-site",
      isPrivate: false,
      runs: 18,
      jobs: 18,
      healthScore: 96,
      grade: "A+",
      monthlyCostUsd: 0.9,
      monthlyBilledMinutes: 450,
      roundingWastePct: 0.11,
      cacheUtilizationPct: 0.08,
      cacheUsageBytes: Math.round(0.8 * 1024 ** 3),
      cacheThrashing: false,
      estimatedMonthlySavingsUsd: 0,
      topIssue: "Healthy — using ubuntu-slim & concurrency cancel",
    },
  ];

  return aggregateOrgReports({ org: "acme", demo: true, days: 14, repos });
}

/**
 * Summarizes individual repository audit results into an Org FinOps Leaderboard.
 */
export function aggregateOrgReports({ org, demo = false, days = 14, repos = [], failedRepos = [] }) {
  const sorted = [...repos].sort(
    (a, b) => b.monthlyCostUsd - a.monthlyCostUsd || b.monthlyBilledMinutes - a.monthlyBilledMinutes
  );

  const totalMonthlyCostUsd = round(sorted.reduce((s, r) => s + r.monthlyCostUsd, 0), 2);
  const privateMonthlyCostUsd = round(
    sorted.filter((r) => r.isPrivate).reduce((s, r) => s + r.monthlyCostUsd, 0),
    2
  );
  const totalMonthlyBilledMinutes = Math.round(
    sorted.reduce((s, r) => s + r.monthlyBilledMinutes, 0)
  );
  const totalEstimatedMonthlySavingsUsd = round(
    sorted.reduce((s, r) => s + r.estimatedMonthlySavingsUsd, 0),
    2
  );
  const thrashingReposCount = sorted.filter((r) => r.cacheThrashing).length;
  const avgHealthScore = sorted.length
    ? Math.round(sorted.reduce((s, r) => s + r.healthScore, 0) / sorted.length)
    : 100;

  return {
    meta: {
      org,
      demo,
      days,
      generatedAt: new Date().toISOString(),
      reposAudited: sorted.length,
      failedReposCount: failedRepos.length,
    },
    summary: {
      avgHealthScore,
      totalMonthlyCostUsd,
      privateMonthlyCostUsd,
      annualizedSpendUsd: round(privateMonthlyCostUsd * 12, 2),
      totalMonthlyBilledMinutes,
      totalEstimatedMonthlySavingsUsd,
      annualizedSavingsUsd: round(totalEstimatedMonthlySavingsUsd * 12, 2),
      thrashingReposCount,
    },
    repos: sorted,
    failedRepos,
  };
}

export function summarizeSingleAuditForOrg(report) {
  const topRec = report.recommendations?.items?.[0];
  return {
    repo: report.meta.repo,
    isPrivate: report.spend.isPrivate,
    runs: report.spend.totals.runs,
    jobs: report.spend.totals.jobs,
    healthScore: report.health?.score ?? 0,
    grade: report.health?.grade ?? "N/A",
    monthlyCostUsd: report.spend.totals.projectedMonthlyCostUsd,
    monthlyBilledMinutes: report.spend.totals.projectedMonthlyBilledMinutes,
    roundingWastePct: report.spend.totals.roundingWastePct,
    cacheUtilizationPct: report.cache.available ? report.cache.utilizationPct : 0,
    cacheUsageBytes: report.cache.available ? report.cache.usageBytes : 0,
    cacheThrashing: Boolean(report.cache.available && report.cache.thrashing.detected),
    estimatedMonthlySavingsUsd: report.recommendations.summary.estimatedMonthlySavingsUsd,
    topIssue: topRec ? topRec.title : "Healthy — no major issues",
  };
}

export function renderOrgTerminal(orgReport) {
  const s = orgReport.summary;
  const lines = [
    "",
    `gh-actions-audit org  •  ${orgReport.meta.org}${orgReport.meta.demo ? " [DEMO MODE]" : ""}  (${orgReport.meta.reposAudited} active repos, last ${orgReport.meta.days}d)`,
    "─".repeat(86),
    `  Org Avg Health Score:   ${s.avgHealthScore}/100   •   Repos Thrashing 10 GB Cache: ${s.thrashingReposCount}`,
    `  Private CI Spend:       ${formatUsd(s.privateMonthlyCostUsd)}/mo  (${formatUsd(s.annualizedSpendUsd)}/year)  •  ${formatMinutes(s.totalMonthlyBilledMinutes)}/mo billed`,
    `  Est. Org-Wide Savings:  ~${formatUsd(s.totalEstimatedMonthlySavingsUsd)}/mo  (~${formatUsd(s.annualizedSavingsUsd)}/year)`,
    "",
    "  Repository                Grade   $/mo    Billed/mo  Round%  Cache%  Est. Save/mo",
    "  " + "─".repeat(82),
  ];

  for (const r of orgReport.repos) {
    const repoCol = truncate(r.repo, 24).padEnd(24);
    const gradeCol = `${r.grade} (${r.healthScore})`.padEnd(7);
    const costCol = formatUsd(r.monthlyCostUsd).padStart(7);
    const minCol = formatMinutes(r.monthlyBilledMinutes).padStart(9);
    const rndCol = formatPct(r.roundingWastePct).padStart(7);
    const cacheCol = (r.cacheThrashing ? `!${formatPct(r.cacheUtilizationPct)}` : formatPct(r.cacheUtilizationPct)).padStart(7);
    const saveCol = formatUsd(r.estimatedMonthlySavingsUsd).padStart(12);
    lines.push(`  ${repoCol}  ${gradeCol} ${costCol}  ${minCol}  ${rndCol}  ${cacheCol}  ${saveCol}`);
    lines.push(`    └─ ${truncate(r.topIssue, 78)}`);
  }

  if (orgReport.failedRepos.length > 0) {
    lines.push("");
    lines.push(`  Skipped ${orgReport.failedRepos.length} repo(s) due to permissions/errors.`);
  }
  lines.push("");
  return lines.join("\n");
}

export function renderOrgMarkdown(orgReport) {
  const s = orgReport.summary;
  const lines = [
    `# GitHub Organization Actions FinOps Leaderboard — \`${orgReport.meta.org}\``,
    "",
    `> **Audited:** ${orgReport.meta.reposAudited} active repos (last ${orgReport.meta.days}d) · **Org Avg CI Health:** ${s.avgHealthScore}/100 · **Private Spend:** **${formatUsd(s.privateMonthlyCostUsd)}/mo** (${formatUsd(s.annualizedSpendUsd)}/yr) · **Est. Savings:** **~${formatUsd(s.totalEstimatedMonthlySavingsUsd)}/mo** (~${formatUsd(s.annualizedSavingsUsd)}/yr)`,
    "",
    "| Repository | Visibility | Health | Spend / mo | Billed / mo | Rounding % | Cache Cap | Est. Savings / mo | Top Action |",
    "| :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: | :--- |",
  ];
  for (const r of orgReport.repos) {
    lines.push(
      `| \`${r.repo}\` | ${r.isPrivate ? "Private" : "Public"} | **${r.grade}** (${r.healthScore}) | ${formatUsd(r.monthlyCostUsd)} | ${formatMinutes(r.monthlyBilledMinutes)} | ${formatPct(r.roundingWastePct)} | ${r.cacheThrashing ? "⚠️ " : ""}${formatBytes(r.cacheUsageBytes)} (${formatPct(r.cacheUtilizationPct)}) | **${formatUsd(r.estimatedMonthlySavingsUsd)}** | ${r.topIssue.replace(/\|/g, "\\|")} |`
    );
  }
  lines.push("");
  return lines.join("\n");
}
