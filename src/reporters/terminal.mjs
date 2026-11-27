/**
 * Crisp ANSI Terminal Reporter (zero dependencies, respects NO_COLOR & non-TTY).
 */

import { formatBytes, formatDuration, formatMinutes, formatPct, formatRate, formatUsd, round, truncate } from "../utils.mjs";

function makePalette(useColor) {
  const wrap = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    red: wrap("31"),
    green: wrap("32"),
    yellow: wrap("33"),
    blue: wrap("34"),
    magenta: wrap("35"),
    cyan: wrap("36"),
    white: wrap("37"),
    bgRed: wrap("41;37;1"),
    bgYellow: wrap("43;30;1"),
    bgGreen: wrap("42;30;1"),
  };
}

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;]*m/g, "");
}

function padRight(s, width) {
  const len = stripAnsi(s).length;
  return len >= width ? s : s + " ".repeat(width - len);
}

function padLeft(s, width) {
  const len = stripAnsi(s).length;
  return len >= width ? s : " ".repeat(width - len) + s;
}

function renderBar(ratio, width = 16, c) {
  const clamped = Math.max(0, Math.min(1, ratio || 0));
  const filled = Math.round(clamped * width);
  const empty = Math.max(0, width - filled);
  const bar = "█".repeat(filled) + "░".repeat(empty);
  if (clamped >= 0.85) return c.red(bar);
  if (clamped >= 0.65) return c.yellow(bar);
  return c.cyan(bar);
}

function renderTable(headers, rows, alignments = [], c) {
  const widths = headers.map((h, i) => {
    let max = stripAnsi(h).length;
    for (const r of rows) {
      const cellLen = stripAnsi(r[i] ?? "").length;
      if (cellLen > max) max = cellLen;
    }
    return max;
  });

  const formatRow = (cols) =>
    cols
      .map((val, i) => (alignments[i] === "right" ? padLeft(val ?? "", widths[i]) : padRight(val ?? "", widths[i])))
      .join("  ");

  const lines = [];
  lines.push("  " + c.bold(formatRow(headers)));
  lines.push("  " + c.dim(widths.map((w) => "─".repeat(w)).join("──")));
  for (const r of rows) {
    lines.push("  " + formatRow(r));
  }
  return lines.join("\n");
}

function renderSparkline(values) {
  if (!values || !values.length) return "";
  const ticks = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
  const max = Math.max(...values, 0.0001);
  return values
    .map((v) => ticks[Math.min(ticks.length - 1, Math.floor((Math.max(0, v) / max) * (ticks.length - 1)))])
    .join("");
}

/**
 * Renders the complete audit report for terminal display.
 * @param {any} report
 * @param {{ color?: boolean }} [opts]
 */
export function renderTerminalReport(report, opts = {}) {
  const useColor =
    opts.color !== undefined
      ? opts.color
      : Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const c = makePalette(useColor);
  const { meta, health, spend, cache, artifacts, trends, reliability, yaml, recommendations, warnings = [] } = report;

  const out = [];
  const line = (s = "") => out.push(s);

  // Header
  line();
  line(
    c.bold(c.cyan("gh-actions-audit")) +
      c.dim(` v${meta.version}  •  `) +
      c.bold(meta.repo) +
      (meta.demo ? c.yellow(" [DEMO MODE]") : "") +
      (spend.isPrivate ? c.dim(" (private)") : c.green(" (public — standard runners free)"))
  );
  line(
    c.dim(
      `Window: last ${spend.windowDaysRequested}d (effective ${spend.effectiveWindowDays}d)  •  ${spend.totals.runs} runs / ${spend.totals.jobs} jobs  •  Pricing: ${meta.pricingProfile}`
    )
  );
  line(c.dim("─".repeat(78)));

  if (warnings.length > 0) {
    for (const w of warnings) {
      line(c.yellow(`  ⚠ ${w}`));
    }
    line();
  }

  // Executive Summary
  const costLabel = spend.isPrivate ? "Est. Spend" : "Compute Value";
  const roundPctColor =
    spend.totals.roundingWastePct >= 0.30
      ? c.red
      : spend.totals.roundingWastePct >= 0.18
        ? c.yellow
        : c.green;

  line(c.bold("EXECUTIVE SUMMARY"));
  if (health) {
    const scoreColorFn =
      health.score >= 85 ? c.green : health.score >= 65 ? c.cyan : health.score >= 50 ? c.yellow : c.red;
    const p = health.pillars || {};
    line(
      `  ${c.dim("CI Health Score:")}     ${c.bold(scoreColorFn(`${health.score}/100 (Grade ${health.grade})`))}   ` +
        c.dim(
          `Billing ${p.billing?.score ?? 0}/${p.billing?.max ?? 30}  •  Cache ${p.cache?.score ?? 0}/${p.cache?.max ?? 25}  •  Reliability ${p.reliability?.score ?? 0}/${p.reliability?.max ?? 25}  •  Hygiene ${p.hygiene?.score ?? 0}/${p.hygiene?.max ?? 20}`
        )
    );
  }
  if (spend.totals.runs === 0) {
    line(
      c.yellow(
        `  No workflow runs found in the last ${spend.windowDaysRequested} day(s). Try \`--days 60\` or check \`--branch\`.`
      )
    );
  } else {
    const publicHint = spend.isPrivate ? "" : c.dim(" (free on public repos)");
    line(
      `  ${c.dim(`${costLabel} (window):`)}  ${c.bold(formatUsd(spend.totals.totalCostUsd))}   ` +
        `${c.dim("Projected / mo:")} ${c.bold(formatUsd(spend.totals.projectedMonthlyCostUsd))} ` +
        c.dim(`(${formatMinutes(spend.totals.projectedMonthlyBilledMinutes)}/mo billed)`) +
        publicHint
    );
    line(
      `  ${c.dim("Actual vs Billed:")}    ${formatMinutes(spend.totals.actualHostedMinutes)} actual → ` +
        `${c.bold(formatMinutes(spend.totals.billedMinutes))} billed  ` +
        `(${roundPctColor(`+${formatMinutes(spend.totals.roundingWasteMinutes)} / ${formatPct(spend.totals.roundingWastePct)} rounding waste`)} = ${roundPctColor(formatUsd(spend.totals.projectedMonthlyRoundingWasteUsd) + "/mo")})`
    );
    line(
      `  ${c.dim("Failed / Cancelled:")}  ${formatMinutes(spend.totals.failedBilledMinutes)} failed (${formatUsd(spend.totals.failedCostUsd)})  •  ` +
        `${formatMinutes(spend.totals.cancelledBilledMinutes)} cancelled (${formatUsd(spend.totals.cancelledCostUsd)})`
    );
  }

  if (cache.available) {
    const utilMeter = renderBar(cache.utilizationPct, 18, c);
    const thrashTag = cache.thrashing.detected
      ? cache.thrashing.severity === "high"
        ? c.bgRed(" THRASHING ")
        : c.bgYellow(" ELEVATED ")
      : c.bgGreen(" HEALTHY ");
    line(
      `  ${c.dim("Cache Storage Cap:")}   [${utilMeter}] ${c.bold(formatBytes(cache.usageBytes))} / ${formatBytes(cache.limitBytes)} ` +
        `(${formatPct(cache.utilizationPct)}, ${cache.activeCount} entries) ${thrashTag}`
    );
  }

  if (recommendations.summary.count > 0) {
    const savingsHeadline = spend.isPrivate
      ? `~${formatUsd(recommendations.summary.estimatedMonthlySavingsUsd)}/mo`
      : `~${formatMinutes(recommendations.summary.estimatedMonthlySavingsMinutes)}/mo saved`;
    const savingsDetail = spend.isPrivate
      ? `(${formatPct(recommendations.summary.estimatedSavingsPct)} reduction, ~${formatMinutes(recommendations.summary.estimatedMonthlySavingsMinutes)}/mo)`
      : `(~${formatUsd(recommendations.summary.estimatedMonthlySavingsUsd)}/mo compute value, ${formatPct(recommendations.summary.estimatedSavingsPct)} faster)`;
    line(
      `  ${c.dim("Potential Savings:")}   ${c.bold(c.green(savingsHeadline))} ` +
        c.green(savingsDetail) +
        c.dim(` across ${recommendations.summary.count} action(s)`)
    );
  }

  if (trends?.daily?.length >= 2) {
    const spark = renderSparkline(trends.daily.map((d) => d.costUsd));
    const spikeNote =
      trends.spikes?.length > 0
        ? c.red(`  ⚠ ${trends.spikes.length} spike day(s): ${trends.spikes.map((s) => `${s.date} (${s.multiplierVsMedian}x)`).join(", ")}`)
        : c.dim(`  (median ${formatUsd(trends.medianDailyCostUsd)}/day)`);
    line(`  ${c.dim("Daily Spend Trend:")}   ${c.cyan(spark)}${spikeNote}`);
  }
  if (trends?.queue?.sampledJobs > 0) {
    line(
      `  ${c.dim("Runner Queue Wait:")}   p50 ${formatDuration(trends.queue.p50Seconds)}  •  p95 ${c.bold(formatDuration(trends.queue.p95Seconds))}  •  total wait ${formatMinutes(trends.queue.totalWaitMinutes)}`
    );
  }
  if (artifacts?.available && artifacts.activeCount > 0) {
    line(
      `  ${c.dim("Artifacts Storage:")}   ${c.bold(formatBytes(artifacts.totalBytes))} (${artifacts.activeCount} active, ${artifacts.longRetentionCount} with >14d retention)`
    );
  }

  // 1. Spend by Workflow
  if (spend.workflows.length > 0) {
    line();
    line(c.bold("1. SPEND & ROUNDING WASTE BY WORKFLOW"));
    const maxCost = Math.max(...spend.workflows.map((w) => w.costUsd), 0.0001);
    const wfRows = spend.workflows.slice(0, 10).map((w) => [
      truncate(w.workflow, 24),
      String(w.runs),
      String(w.jobs),
      formatMinutes(w.billedMinutes),
      formatPct(w.roundingWastePct),
      formatUsd(w.costUsd),
      formatUsd(w.monthlyCostUsd),
      renderBar(w.costUsd / maxCost, 12, c),
    ]);
    line(
      renderTable(
        ["Workflow", "Runs", "Jobs", "Billed", "Round%", "Window $", "Proj $/mo", "Share"],
        wfRows,
        ["left", "right", "right", "right", "right", "right", "right", "left"],
        c
      )
    );
  }

  // 2. Spend by Runner Tier
  if (spend.runners.length > 0) {
    line();
    line(c.bold("2. RUNNER TIER BREAKDOWN"));
    const rRows = spend.runners.map((r) => [
      r.tier,
      r.hosted ? `${formatRate(r.ratePerMin)}/m` : "self-hosted",
      String(r.jobs),
      formatMinutes(r.actualMinutes),
      r.hosted ? formatMinutes(r.billedMinutes) : "-",
      formatUsd(r.monthlyCostUsd),
      formatPct(r.shareOfCost),
    ]);
    line(
      renderTable(
        ["Tier", "Rate", "Jobs", "Actual", "Billed", "Proj $/mo", "Cost Share"],
        rRows,
        ["left", "right", "right", "right", "right", "right", "right"],
        c
      )
    );
  }

  // 3. Billing-Rounding Offenders
  if (spend.roundingOffenders.length > 0) {
    line();
    line(c.bold("3. TOP BILLING-ROUNDING OFFENDERS") + c.dim(" (per-job ceiling to whole minute)"));
    const offRows = spend.roundingOffenders.slice(0, 8).map((j) => [
      truncate(`${j.workflow} / ${j.jobName}`, 32),
      j.runnerTier,
      String(j.executions),
      formatDuration(j.avgSeconds),
      `${j.totalBilledMin}m`,
      c.yellow(formatPct(j.roundingWasteRatio)),
      formatUsd(j.monthlyRoundingWasteUsd),
    ]);
    line(
      renderTable(
        ["Workflow / Job", "Runner", "Execs", "Avg Run", "Billed", "Waste%", "Waste $/mo"],
        offRows,
        ["left", "left", "right", "right", "right", "right", "right"],
        c
      )
    );
  }

  // 4. Cache Health & Thrashing
  line();
  line(c.bold("4. ACTIONS CACHE HEALTH & EVICTION DIAGNOSTICS"));
  if (!cache.available) {
    line(c.dim("  Cache API unavailable (provide a GitHub token with actions:read or repo scope)."));
  } else {
    if (cache.thrashing.reasons.length > 0) {
      for (const reason of cache.thrashing.reasons) {
        const icon = cache.thrashing.severity === "high" ? c.red("  ✖ ") : c.yellow("  ⚠ ");
        line(icon + reason);
      }
      line();
    }

    line(
      `  ${c.dim("Write-only (never reused):")} ${c.bold(String(cache.neverReused.count))} entries ` +
        `(${formatBytes(cache.neverReused.bytes)}, ${formatPct(cache.neverReused.shareOfBytes)} of storage)`
    );
    line(
      `  ${c.dim(`Stale (>=${cache.staleDaysThreshold || 5}d untouched):`)}   ${c.bold(String(cache.staleEntries.count))} entries ` +
        `(${formatBytes(cache.staleEntries.bytes)})   •   ` +
        `${c.dim("Non-default branch bloat:")} ${formatBytes(cache.prBranchBloat.bytes)} (${formatPct(cache.prBranchBloat.shareOfBytes)})`
    );
    if (cache.thrashing.daysToFillCap !== null) {
      line(
        `  ${c.dim("Daily cache churn:")}         ~${formatBytes(cache.thrashing.dailyCreationBytes)}/day ` +
          `(fills ${formatBytes(cache.limitBytes)} cap every ~${cache.thrashing.daysToFillCap}d)`
      );
    }
    if (cache.truncated) {
      line(
        c.dim(`  Note: Showing top ${cache.listedCount} of ${cache.activeCount} active cache entries.`)
      );
    }

    if (cache.prefixes.length > 0) {
      line();
      const pRows = cache.prefixes.slice(0, 8).map((p) => {
        const reuseStr =
          p.reuseRate === null
            ? c.dim("n/a")
            : p.reuseRate < 0.35
              ? c.red(formatPct(p.reuseRate))
              : p.reuseRate < 0.7
                ? c.yellow(formatPct(p.reuseRate))
                : c.green(formatPct(p.reuseRate));
        return [
          truncate(p.prefix, 34),
          String(p.count),
          formatBytes(p.bytes),
          formatPct(p.shareOfBytes),
          reuseStr,
          String(p.neverReusedCount),
        ];
      });
      line(
        renderTable(
          ["Cache Key Prefix", "Entries", "Size", "Share", "Reuse%", "Write-Only"],
          pRows,
          ["left", "right", "right", "right", "right", "right"],
          c
        )
      );
    }

    if (cache.logHitRate.sampledJobs > 0) {
      line();
      const lr = cache.logHitRate;
      const hrStr = lr.hitRate !== null ? formatPct(lr.hitRate) : "n/a";
      line(
        `  ${c.bold("Empirical Log Cache Hit Rate")} ${c.dim(`(sampled ${lr.sampledJobs} jobs, ${lr.totalLookups} lookups):`)} ` +
          `${c.bold(hrStr)}  ` +
          c.dim(`(exact: ${lr.exactHits}, prefix restore: ${lr.prefixRestores}, miss: ${lr.misses})`)
      );
    }

    if (cache.pruneCandidates.length > 0) {
      const reclaimBytes = cache.pruneCandidates.reduce((s, x) => s + x.sizeBytes, 0);
      line(
        c.dim(
          `  Tip: ${cache.pruneCandidates.length} stale/write-only cache(s) (${formatBytes(reclaimBytes)}) can be safely pruned via \`gh-actions-audit prune-caches\`.`
        )
      );
    }
  }

  // 5. Slowest Steps, Flakiness & Concurrency
  line();
  line(c.bold("5. BOTTLENECKS, FLAKY RE-RUNS & CONCURRENCY"));
  line(
    `  ${c.dim("Flaky re-runs:")}          ${reliability.flakiness.flakyRunsCount} run(s) retried  •  ` +
      `${reliability.flakiness.wastedMinutes}m wasted (${formatUsd(reliability.flakiness.wastedUsd)}, ~${formatUsd(reliability.flakiness.projectedMonthlyWastedUsd)}/mo)`
  );
  line(
    `  ${c.dim("Overlapping runs:")}       ${reliability.concurrencyOverlap.overlappingRunsCount} superseded run(s) not cancelled  •  ` +
      `${reliability.concurrencyOverlap.wastedMinutes}m wasted (~${formatUsd(reliability.concurrencyOverlap.projectedMonthlyWastedUsd)}/mo)`
  );

  if (reliability.slowestSteps.length > 0) {
    line();
    const sRows = reliability.slowestSteps.slice(0, 7).map((s) => [
      truncate(`${s.jobName} › ${s.stepName}`, 38),
      String(s.executions),
      formatDuration(s.p50Seconds),
      formatDuration(s.p95Seconds),
      formatMinutes(s.totalMinutes),
      s.failureRate > 0 ? c.red(formatPct(s.failureRate)) : c.dim("0%"),
    ]);
    line(
      renderTable(
        ["Job › Step", "Runs", "p50", "p95", "Total Time", "Fail%"],
        sRows,
        ["left", "right", "right", "right", "right", "right"],
        c
      )
    );
  }

  // 6. Static YAML Findings
  if (yaml.scannedFiles > 0) {
    line();
    line(c.bold(`6. WORKFLOW YAML STATIC AUDIT`) + c.dim(` (${yaml.scannedFiles} file(s) scanned)`));
    if (yaml.findings.length === 0) {
      line(c.green("  ✓ No common workflow YAML anti-patterns detected."));
    } else {
      for (const f of yaml.findings) {
        const badge =
          f.severity === "high"
            ? c.red("[HIGH]")
            : f.severity === "medium"
              ? c.yellow("[MED] ")
              : c.dim("[LOW] ");
        line(`  ${badge} ${c.bold(f.file)}:${f.line} — ${f.title}`);
        line(`         ${c.dim(f.detail)}`);
      }
    }
  }

  // 7. Ranked Actionable Recommendations
  line();
  line(c.bold("7. PRIORITIZED OPTIMIZATION PLAN"));
  if (recommendations.items.length === 0) {
    line(c.green("  ✓ Your GitHub Actions setup looks lean and well-tuned!"));
  } else {
    recommendations.items.forEach((rec, idx) => {
      const pTag =
        rec.priority === "high"
          ? c.red("HIGH")
          : rec.priority === "medium"
            ? c.yellow("MED")
            : c.cyan("LOW");
      const savingsStr =
        rec.estimatedMonthlySavingsUsd > 0 || rec.estimatedMonthlySavingsMinutes > 0
          ? c.green(
              `  Est. savings: ~${formatUsd(rec.estimatedMonthlySavingsUsd)}/mo` +
                (rec.estimatedMonthlySavingsMinutes > 0
                  ? ` (~${formatMinutes(rec.estimatedMonthlySavingsMinutes)}/mo)`
                  : "")
            )
          : "";
      line();
      line(`  ${c.bold(`${idx + 1}.`)} [${pTag}] ${c.bold(rec.title)}`);
      if (savingsStr) line(`    ${savingsStr}`);
      line(`     ${rec.impact}`);
      if (rec.yamlSnippet) {
        line(c.dim("     Suggested YAML:"));
        for (const snippetLine of rec.yamlSnippet.split("\n")) {
          line(c.cyan(`       ${snippetLine}`));
        }
      }
    });
  }

  line();
  line(
    c.dim(
      `Generated by gh-actions-audit  •  API calls: ${meta.apiRequests}` +
        (meta.rateLimitRemaining !== null ? `  •  Rate limit remaining: ${meta.rateLimitRemaining}` : "")
    )
  );
  line();

  return out.join("\n");
}
