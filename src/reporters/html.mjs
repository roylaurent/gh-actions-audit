/**
 * Self-Contained Interactive HTML FinOps & CI Observability Dashboard.
 * Zero external CDNs, zero trackers, XSS-safe, dark/light mode, interactive
 * What-If Savings Simulator, SVG daily spend chart, cache cap breakdown,
 * critical-path step waterfall, and 1-click Copy YAML Patch buttons.
 */

import { formatBytes, formatDuration, formatMinutes, formatPct, formatRate, formatUsd, round } from "../utils.mjs";
import { renderMarkdownReport } from "./markdown.mjs";

function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function scoreColor(score) {
  if (score >= 85) return "#10b981";
  if (score >= 70) return "#3b82f6";
  if (score >= 50) return "#f59e0b";
  return "#ef4444";
}

function buildDailySvgChart(daily, spikes) {
  if (!daily || daily.length < 2) {
    return `<div class="empty-note">Not enough daily data points to plot a trend chart yet.</div>`;
  }
  const W = 720;
  const H = 190;
  const padL = 48;
  const padR = 16;
  const padT = 18;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxCost = Math.max(...daily.map((d) => d.costUsd), 0.01);
  const spikeDates = new Set((spikes || []).map((s) => s.date));

  const pts = daily.map((d, i) => {
    const x = padL + (i / Math.max(1, daily.length - 1)) * plotW;
    const y = padT + plotH - (d.costUsd / maxCost) * plotH;
    return { ...d, x: round(x, 1), y: round(y, 1) };
  });

  const linePath = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ");
  const areaPath = `${linePath} L${pts[pts.length - 1].x},${padT + plotH} L${pts[0].x},${padT + plotH} Z`;

  const gridLines = [0, 0.5, 1].map((frac) => {
    const y = round(padT + plotH - frac * plotH, 1);
    const val = formatUsd(maxCost * frac);
    return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border)" stroke-dasharray="3 4"/>
            <text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="var(--muted)" font-size="11">${esc(val)}</text>`;
  });

  const labelStep = Math.max(1, Math.ceil(pts.length / 7));
  const xLabels = pts
    .filter((_, i) => i % labelStep === 0 || i === pts.length - 1)
    .map(
      (p) =>
        `<text x="${p.x}" y="${H - 8}" text-anchor="middle" fill="var(--muted)" font-size="11">${esc(p.date.slice(5))}</text>`
    );

  const dots = pts.map((p) => {
    const isSpike = spikeDates.has(p.date);
    const r = isSpike ? 5.5 : 3.5;
    const fill = isSpike ? "#ef4444" : "#38bdf8";
    const tip = `${p.date}: ${formatUsd(p.costUsd)} (${p.billedMinutes}m billed, ${p.runs} runs${p.failedRuns ? `, ${p.failedRuns} failed` : ""})${isSpike ? " — ANOMALY SPIKE" : ""}`;
    return `<circle cx="${p.x}" cy="${p.y}" r="${r}" fill="${fill}" stroke="var(--card)" stroke-width="2"><title>${esc(tip)}</title></circle>`;
  });

  return `
  <svg viewBox="0 0 ${W} ${H}" class="trend-svg" role="img" aria-label="Daily CI spend trend">
    <defs>
      <linearGradient id="spendGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.35"/>
        <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.02"/>
      </linearGradient>
    </defs>
    ${gridLines.join("\n")}
    <path d="${areaPath}" fill="url(#spendGrad)"/>
    <path d="${linePath}" fill="none" stroke="#38bdf8" stroke-width="2.5" stroke-linejoin="round"/>
    ${dots.join("\n")}
    ${xLabels.join("\n")}
  </svg>`;
}

/**
 * Renders a complete single-repo interactive HTML dashboard.
 * @param {any} report
 */
export function renderHtmlReport(report) {
  const { meta, spend, cache, reliability, yaml, recommendations, health, trends, artifacts, warnings = [] } = report;
  const h = health || { score: 0, grade: "N/A", status: "unknown", pillars: {} };
  const ringR = 46;
  const ringC = round(2 * Math.PI * ringR, 2);
  const ringOffset = round(ringC * (1 - (h.score || 0) / 100), 2);
  const ringStroke = scoreColor(h.score || 0);

  const mdExport = renderMarkdownReport(report);
  const simData = {
    isPrivate: spend.isPrivate,
    baseMonthlyUsd: spend.totals.projectedMonthlyCostUsd,
    baseMonthlyMinutes: spend.totals.projectedMonthlyBilledMinutes,
    items: recommendations.items.map((r) => ({
      id: r.id,
      title: r.title,
      priority: r.priority,
      usd: r.estimatedMonthlySavingsUsd,
      min: r.estimatedMonthlySavingsMinutes,
    })),
    markdown: mdExport,
  };

  const cachePalette = ["#ef4444", "#f59e0b", "#38bdf8", "#a78bfa", "#10b981", "#ec4899"];
  const cacheBarSegments = (cache.prefixes || [])
    .slice(0, 6)
    .map((p, idx) => {
      const wPct = round((p.bytes / Math.max(cache.limitBytes || 1, 1)) * 100, 2);
      const color = p.reuseRate !== null && p.reuseRate < 0.2 ? "#ef4444" : cachePalette[idx % cachePalette.length];
      return `<div class="seg" style="width:${Math.max(wPct, 1)}%;background:${color}" title="${esc(p.prefix)}: ${esc(formatBytes(p.bytes))} (${p.count} entries)"></div>`;
    })
    .join("");

  const maxStepMin = Math.max(...(reliability.slowestSteps || []).map((s) => s.totalMinutes), 0.1);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>gh-actions-audit — ${esc(meta.repo)}</title>
<style>
  :root {
    --bg: #0b101b;
    --surface: #111827;
    --card: #161f31;
    --border: #263248;
    --text: #e5edf7;
    --muted: #8fa1bc;
    --accent: #38bdf8;
    --green: #10b981;
    --yellow: #f59e0b;
    --red: #ef4444;
    --code-bg: #0a0f1a;
    --shadow: 0 10px 30px rgba(0,0,0,0.32);
  }
  [data-theme="light"] {
    --bg: #f4f7fb;
    --surface: #ffffff;
    --card: #ffffff;
    --border: #dce4f0;
    --text: #0f172a;
    --muted: #52627a;
    --accent: #0284c7;
    --green: #059669;
    --yellow: #d97706;
    --red: #dc2626;
    --code-bg: #f1f5f9;
    --shadow: 0 6px 20px rgba(15,23,42,0.06);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }
  .wrap { max-width: 1180px; margin: 0 auto; padding: 24px 20px 64px; }
  header {
    display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
    gap: 16px; margin-bottom: 22px; padding-bottom: 18px; border-bottom: 1px solid var(--border);
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .logo {
    width: 38px; height: 38px; border-radius: 10px;
    background: linear-gradient(135deg, #0284c7, #38bdf8);
    display: grid; place-items: center; font-weight: 800; color: #fff; font-size: 16px;
  }
  h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
  .subtitle { font-size: 13px; color: var(--muted); }
  .header-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  button.btn {
    background: var(--card); color: var(--text); border: 1px solid var(--border);
    padding: 8px 13px; border-radius: 8px; font-size: 13px; font-weight: 600;
    cursor: pointer; transition: border-color .15s, transform .1s;
  }
  button.btn:hover { border-color: var(--accent); }
  button.btn.primary { background: var(--accent); color: #06121f; border-color: transparent; }
  .pill {
    display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px;
    font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;
  }
  .pill.high, .pill.red { background: rgba(239,68,68,0.16); color: var(--red); }
  .pill.medium, .pill.yellow { background: rgba(245,158,11,0.16); color: var(--yellow); }
  .pill.low, .pill.blue { background: rgba(56,189,248,0.16); color: var(--accent); }
  .pill.green { background: rgba(16,185,129,0.16); color: var(--green); }

  .hero-grid {
    display: grid; grid-template-columns: 310px 1fr; gap: 18px; margin-bottom: 20px;
  }
  @media (max-width: 860px) { .hero-grid { grid-template-columns: 1fr; } }

  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 14px;
    padding: 18px 20px; box-shadow: var(--shadow);
  }
  .card h2 {
    margin: 0 0 12px; font-size: 14px; text-transform: uppercase;
    letter-spacing: 0.06em; color: var(--muted);
  }
  .score-box { display: flex; align-items: center; gap: 18px; margin-bottom: 14px; }
  .score-ring { position: relative; width: 112px; height: 112px; flex-shrink: 0; }
  .score-ring svg { transform: rotate(-90deg); width: 112px; height: 112px; }
  .score-center {
    position: absolute; inset: 0; display: flex; flex-direction: column;
    align-items: center; justify-content: center;
  }
  .score-num { font-size: 28px; font-weight: 800; line-height: 1; }
  .score-grade { font-size: 13px; font-weight: 700; color: var(--muted); margin-top: 2px; }
  .pillar { margin-bottom: 9px; }
  .pillar-top { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 4px; }
  .bar-track { height: 7px; background: var(--border); border-radius: 999px; overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 999px; background: var(--accent); }

  .kpi-grid {
    display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px;
  }
  @media (max-width: 680px) { .kpi-grid { grid-template-columns: 1fr 1fr; } }
  .kpi {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px;
  }
  .kpi-label { font-size: 12px; color: var(--muted); }
  .kpi-val { font-size: 22px; font-weight: 800; margin: 4px 0 2px; letter-spacing: -0.02em; }
  .kpi-sub { font-size: 12px; color: var(--muted); }

  .tabs {
    display: flex; gap: 6px; flex-wrap: wrap; margin: 20px 0 16px;
    border-bottom: 1px solid var(--border); padding-bottom: 10px;
  }
  .tab {
    background: transparent; border: 1px solid transparent; color: var(--muted);
    padding: 8px 14px; border-radius: 8px; font-size: 13px; font-weight: 600; cursor: pointer;
  }
  .tab.active { background: var(--card); color: var(--text); border-color: var(--border); }
  .panel { display: none; }
  .panel.active { display: block; }

  .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; margin-bottom: 18px; }
  @media (max-width: 900px) { .two-col { grid-template-columns: 1fr; } }

  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th {
    text-align: left; padding: 8px 10px; color: var(--muted); font-weight: 600;
    border-bottom: 1px solid var(--border); font-size: 12px;
  }
  th.r, td.r { text-align: right; }
  td { padding: 9px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  tr:last-child td { border-bottom: none; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    background: var(--code-bg); padding: 2px 6px; border-radius: 5px; font-size: 12px;
  }
  pre {
    background: var(--code-bg); border: 1px solid var(--border); border-radius: 10px;
    padding: 12px 14px; overflow-x: auto; font-size: 12px; margin: 8px 0 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }

  .trend-svg { width: 100%; height: auto; display: block; }
  .cap-bar {
    height: 18px; background: var(--border); border-radius: 999px;
    overflow: hidden; display: flex; margin: 10px 0 12px;
  }
  .cap-bar .seg { height: 100%; border-right: 1px solid var(--card); }

  .sim-banner {
    display: flex; flex-wrap: wrap; gap: 18px; align-items: center; justify-content: space-between;
    background: linear-gradient(135deg, rgba(16,185,129,0.14), rgba(56,189,248,0.10));
    border: 1px solid rgba(16,185,129,0.35); border-radius: 12px; padding: 16px 18px; margin-bottom: 16px;
  }
  .rec-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 14px 16px; margin-bottom: 12px;
  }
  .rec-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
  .rec-title { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 14px; }
  .rec-title input[type="checkbox"] { width: 16px; height: 16px; accent-color: var(--green); cursor: pointer; }
  .rec-impact { font-size: 13px; color: var(--muted); margin: 6px 0 0 26px; }
  .rec-code-wrap { margin: 8px 0 0 26px; position: relative; }
  .copy-mini {
    position: absolute; top: 8px; right: 8px; font-size: 11px; padding: 4px 8px;
    background: var(--card); color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; cursor: pointer;
  }
  .warn-box {
    background: rgba(245,158,11,0.12); border: 1px solid rgba(245,158,11,0.35);
    color: var(--yellow); border-radius: 10px; padding: 10px 14px; margin-bottom: 14px; font-size: 13px;
  }
  .wf-bar { height: 8px; background: var(--accent); border-radius: 999px; display: inline-block; }
  .empty-note { color: var(--muted); font-size: 13px; padding: 14px 0; }
  footer { margin-top: 32px; text-align: center; font-size: 12px; color: var(--muted); }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <div class="logo">GA</div>
      <div>
        <h1>gh-actions-audit · ${esc(meta.repo)} ${meta.demo ? `<span class="pill yellow">Demo</span>` : ""}</h1>
        <div class="subtitle">
          Last ${spend.windowDaysRequested}d (effective ${spend.effectiveWindowDays}d) · ${spend.totals.runs} runs / ${spend.totals.jobs} jobs ·
          ${spend.isPrivate ? "Private repo" : "Public repo (standard runners free)"} · Pricing: ${esc(meta.pricingProfile)}
        </div>
      </div>
    </div>
    <div class="header-actions">
      <button class="btn" id="copyMdBtn">Copy Markdown Report</button>
      <button class="btn" id="themeBtn">Toggle Theme</button>
    </div>
  </header>

  ${warnings.map((w) => `<div class="warn-box">⚠ ${esc(w)}</div>`).join("")}

  <div class="hero-grid">
    <div class="card">
      <h2>CI Health Score</h2>
      <div class="score-box">
        <div class="score-ring">
          <svg viewBox="0 0 112 112">
            <circle cx="56" cy="56" r="${ringR}" fill="none" stroke="var(--border)" stroke-width="10"/>
            <circle cx="56" cy="56" r="${ringR}" fill="none" stroke="${ringStroke}" stroke-width="10"
              stroke-linecap="round" stroke-dasharray="${ringC}" stroke-dashoffset="${ringOffset}"/>
          </svg>
          <div class="score-center">
            <div class="score-num" style="color:${ringStroke}">${h.score}</div>
            <div class="score-grade">Grade ${esc(h.grade)}</div>
          </div>
        </div>
        <div style="flex:1">
          ${[
            ["Billing Efficiency", h.pillars?.billing],
            ["Cache Health", h.pillars?.cache],
            ["Reliability & Speed", h.pillars?.reliability],
            ["Workflow Hygiene", h.pillars?.hygiene],
          ]
            .map(([label, p]) => {
              const pct = Math.round((p?.pct || 0) * 100);
              const col = scoreColor(pct);
              return `<div class="pillar">
                <div class="pillar-top"><span>${esc(label)}</span><strong>${p?.score ?? 0}/${p?.max ?? 0}</strong></div>
                <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${col}"></div></div>
              </div>`;
            })
            .join("")}
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Executive FinOps Summary</h2>
      <div class="kpi-grid">
        <div class="kpi">
          <div class="kpi-label">${spend.isPrivate ? "Projected Monthly Spend" : "Monthly Compute Value"}</div>
          <div class="kpi-val">${esc(formatUsd(spend.totals.projectedMonthlyCostUsd))}<span style="font-size:13px;color:var(--muted)">/mo</span></div>
          <div class="kpi-sub">${esc(formatMinutes(spend.totals.projectedMonthlyBilledMinutes))}/mo billed (${esc(formatUsd(spend.totals.totalCostUsd))} in window)</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Potential Savings</div>
          <div class="kpi-val" style="color:var(--green)">${spend.isPrivate ? `~${esc(formatUsd(recommendations.summary.estimatedMonthlySavingsUsd))}/mo` : `~${esc(formatMinutes(recommendations.summary.estimatedMonthlySavingsMinutes))}/mo`}</div>
          <div class="kpi-sub">~${esc(formatPct(recommendations.summary.estimatedSavingsPct))} cut · ~${esc(formatUsd(round(recommendations.summary.estimatedMonthlySavingsUsd * 12, 2)))}/yr</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Billing Rounding Tax</div>
          <div class="kpi-val" style="color:${spend.totals.roundingWastePct >= 0.25 ? "var(--yellow)" : "var(--text)"}">${esc(formatPct(spend.totals.roundingWastePct))}</div>
          <div class="kpi-sub">${esc(formatMinutes(spend.totals.actualHostedMinutes))} actual → ${esc(formatMinutes(spend.totals.billedMinutes))} billed</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Cache Cap Utilization</div>
          <div class="kpi-val" style="color:${cache.utilizationPct >= 0.85 ? "var(--red)" : cache.utilizationPct >= 0.65 ? "var(--yellow)" : "var(--green)"}">${cache.available ? esc(formatPct(cache.utilizationPct)) : "N/A"}</div>
          <div class="kpi-sub">${cache.available ? `${esc(formatBytes(cache.usageBytes))} / ${esc(formatBytes(cache.limitBytes))} (${cache.activeCount} keys)` : "Token with actions:read needed"}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Runner Queue Delay (p95)</div>
          <div class="kpi-val">${esc(formatDuration(trends?.queue?.p95Seconds || 0))}</div>
          <div class="kpi-sub">p50: ${esc(formatDuration(trends?.queue?.p50Seconds || 0))} · total wait: ${esc(formatMinutes(trends?.queue?.totalWaitMinutes || 0))}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Flaky & Overlap Waste</div>
          <div class="kpi-val">${reliability.flakiness.wastedMinutes + reliability.concurrencyOverlap.wastedMinutes}m</div>
          <div class="kpi-sub">${reliability.flakiness.flakyRunsCount} flaky retries · ${reliability.concurrencyOverlap.overlappingRunsCount} uncancelled overlaps</div>
        </div>
      </div>
    </div>
  </div>

  <div class="tabs" role="tablist">
    <button class="tab active" data-tab="overview">Overview & Simulator</button>
    <button class="tab" data-tab="spend">Spend & Rounding</button>
    <button class="tab" data-tab="cache">Cache & Artifacts</button>
    <button class="tab" data-tab="bottlenecks">Steps & Queue Time</button>
    <button class="tab" data-tab="yaml">YAML Audit (${yaml.findings.length})</button>
  </div>

  <!-- TAB 1: OVERVIEW & WHAT-IF SIMULATOR -->
  <section class="panel active" id="tab-overview">
    <div class="card" style="margin-bottom:18px">
      <h2>Daily Spend Trend & Anomaly Spikes</h2>
      ${buildDailySvgChart(trends?.daily || [], trends?.spikes || [])}
      ${
        (trends?.spikes || []).length > 0
          ? `<div style="margin-top:10px;font-size:13px;color:var(--red)">⚠ Detected ${trends.spikes.length} spend anomaly day(s): ${trends.spikes.map((s) => `<strong>${esc(s.date)}</strong> (${esc(formatUsd(s.costUsd))}, ${s.multiplierVsMedian}x median)`).join(", ")}</div>`
          : `<div style="margin-top:8px;font-size:12px;color:var(--muted)">Hover over any data point for exact daily billed minutes & failures. Median daily spend: ${esc(formatUsd(trends?.medianDailyCostUsd || 0))}.</div>`
      }
    </div>

    <div class="card">
      <h2>Interactive What-If Savings Simulator</h2>
      <div class="sim-banner">
        <div>
          <div style="font-size:12px;color:var(--muted)">Simulated Monthly Bill (with selected fixes)</div>
          <div style="font-size:26px;font-weight:800" id="simNewBill">${esc(formatUsd(spend.totals.projectedMonthlyCostUsd - recommendations.summary.estimatedMonthlySavingsUsd))}/mo</div>
        </div>
        <div>
          <div style="font-size:12px;color:var(--muted)">Monthly Savings</div>
          <div style="font-size:22px;font-weight:800;color:var(--green)" id="simMonthlySave">~${esc(formatUsd(recommendations.summary.estimatedMonthlySavingsUsd))}/mo</div>
        </div>
        <div>
          <div style="font-size:12px;color:var(--muted)">Annualized ROI</div>
          <div style="font-size:22px;font-weight:800;color:var(--accent)" id="simAnnualSave">~${esc(formatUsd(round(recommendations.summary.estimatedMonthlySavingsUsd * 12, 2)))}/yr</div>
        </div>
        <div>
          <div style="font-size:12px;color:var(--muted)">Minutes Reclaimed / mo</div>
          <div style="font-size:22px;font-weight:800" id="simMinSave">~${esc(formatMinutes(recommendations.summary.estimatedMonthlySavingsMinutes))}</div>
        </div>
      </div>

      ${
        recommendations.items.length === 0
          ? `<div class="empty-note">✓ Your GitHub Actions setup looks lean and well-tuned!</div>`
          : recommendations.items
              .map(
                (rec, i) => `
          <div class="rec-card">
            <div class="rec-head">
              <label class="rec-title">
                <input type="checkbox" class="sim-check" data-idx="${i}" checked/>
                <span class="pill ${esc(rec.priority)}">${esc(rec.priority)}</span>
                <span>${esc(rec.title)}</span>
              </label>
              <span class="pill green">${rec.estimatedMonthlySavingsUsd > 0 ? `~${esc(formatUsd(rec.estimatedMonthlySavingsUsd))}/mo` : rec.estimatedMonthlySavingsMinutes > 0 ? `~${esc(formatMinutes(rec.estimatedMonthlySavingsMinutes))}/mo` : "Guardrail"}</span>
            </div>
            <div class="rec-impact">${esc(rec.impact)}</div>
            ${
              rec.yamlSnippet
                ? `<div class="rec-code-wrap"><button class="copy-mini" data-copy-idx="${i}">Copy YAML</button><pre id="yaml-snip-${i}">${esc(rec.yamlSnippet)}</pre></div>`
                : ""
            }
          </div>`
              )
              .join("")
      }
    </div>
  </section>

  <!-- TAB 2: SPEND & ROUNDING -->
  <section class="panel" id="tab-spend">
    <div class="two-col">
      <div class="card">
        <h2>Spend by Workflow</h2>
        <table>
          <thead><tr><th>Workflow</th><th class="r">Runs</th><th class="r">Billed</th><th class="r">Round%</th><th class="r">Proj $/mo</th></tr></thead>
          <tbody>
            ${spend.workflows
              .map(
                (w) => `<tr>
                <td><strong>${esc(w.workflow)}</strong></td>
                <td class="r">${w.runs}</td>
                <td class="r">${esc(formatMinutes(w.billedMinutes))}</td>
                <td class="r">${esc(formatPct(w.roundingWastePct))}</td>
                <td class="r"><strong>${esc(formatUsd(w.monthlyCostUsd))}</strong></td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>
      <div class="card">
        <h2>Spend by Runner Tier</h2>
        <table>
          <thead><tr><th>Tier</th><th class="r">Rate</th><th class="r">Jobs</th><th class="r">Billed</th><th class="r">Share</th></tr></thead>
          <tbody>
            ${spend.runners
              .map(
                (r) => `<tr>
                <td><code>${esc(r.tier)}</code></td>
                <td class="r">${r.hosted ? `${esc(formatRate(r.ratePerMin))}/m` : "self-hosted"}</td>
                <td class="r">${r.jobs}</td>
                <td class="r">${r.hosted ? esc(formatMinutes(r.billedMinutes)) : "-"}</td>
                <td class="r"><strong>${esc(formatPct(r.shareOfCost))}</strong></td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2>Top Per-Job Billing Rounding Offenders</h2>
      ${
        spend.roundingOffenders.length === 0
          ? `<div class="empty-note">No significant per-job rounding waste detected.</div>`
          : `<table>
          <thead><tr><th>Workflow / Job</th><th>Runner</th><th class="r">Execs</th><th class="r">Avg Runtime</th><th class="r">Billed</th><th class="r">Waste%</th><th class="r">Waste $/mo</th></tr></thead>
          <tbody>
            ${spend.roundingOffenders
              .map(
                (j) => `<tr>
                <td>${esc(j.workflow)} / <strong>${esc(j.jobName)}</strong></td>
                <td><code>${esc(j.runnerTier)}</code></td>
                <td class="r">${j.executions}</td>
                <td class="r">${esc(formatDuration(j.avgSeconds))}</td>
                <td class="r">${j.totalBilledMin}m</td>
                <td class="r"><span class="pill ${j.roundingWasteRatio >= 0.4 ? "red" : "yellow"}">${esc(formatPct(j.roundingWasteRatio))}</span></td>
                <td class="r"><strong>${esc(formatUsd(j.monthlyRoundingWasteUsd))}</strong></td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>`
      }
    </div>
  </section>

  <!-- TAB 3: CACHE & ARTIFACTS -->
  <section class="panel" id="tab-cache">
    <div class="card" style="margin-bottom:18px">
      <h2>Repository Cache Cap Breakdown (${cache.available ? `${esc(formatBytes(cache.usageBytes))} / ${esc(formatBytes(cache.limitBytes))}` : "Unavailable"})</h2>
      ${
        !cache.available
          ? `<div class="empty-note">Provide a GitHub token with <code>actions:read</code> to inspect live repository caches.</div>`
          : `
        <div class="cap-bar">${cacheBarSegments}</div>
        ${cache.thrashing.reasons.map((r) => `<div class="warn-box">⚠ ${esc(r)}</div>`).join("")}
        ${
          cache.logHitRate.sampledJobs > 0
            ? `<p style="font-size:13px"><strong>Empirical Log Cache Hit Rate</strong> (${cache.logHitRate.sampledJobs} jobs, ${cache.logHitRate.totalLookups} lookups): <strong>${cache.logHitRate.hitRate !== null ? esc(formatPct(cache.logHitRate.hitRate)) : "n/a"}</strong> (exact: ${cache.logHitRate.exactHits}, prefix restore: ${cache.logHitRate.prefixRestores}, miss: ${cache.logHitRate.misses})</p>`
            : ""
        }
        <table>
          <thead><tr><th>Cache Key Prefix</th><th class="r">Entries</th><th class="r">Size</th><th class="r">Share</th><th class="r">Reuse%</th><th class="r">Write-Only</th></tr></thead>
          <tbody>
            ${cache.prefixes
              .slice(0, 12)
              .map(
                (p) => `<tr>
                <td><code>${esc(p.prefix)}</code></td>
                <td class="r">${p.count}</td>
                <td class="r">${esc(formatBytes(p.bytes))}</td>
                <td class="r">${esc(formatPct(p.shareOfBytes))}</td>
                <td class="r"><span class="pill ${p.reuseRate !== null && p.reuseRate < 0.35 ? "red" : p.reuseRate !== null && p.reuseRate < 0.7 ? "yellow" : "green"}">${p.reuseRate !== null ? esc(formatPct(p.reuseRate)) : "n/a"}</span></td>
                <td class="r">${p.neverReusedCount}</td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>`
      }
    </div>

    <div class="card">
      <h2>Actions Artifact Storage Bloat</h2>
      ${
        !artifacts?.available
          ? `<div class="empty-note">No active artifact storage metadata available.</div>`
          : artifacts.activeCount === 0
            ? `<div class="empty-note">✓ Zero active artifacts stored.</div>`
            : `
        <p style="font-size:13px">Active artifacts: <strong>${artifacts.activeCount}</strong> (${esc(formatBytes(artifacts.totalBytes))}) · Long-retention (&gt;14d): <strong>${artifacts.longRetentionCount}</strong> (${esc(formatBytes(artifacts.longRetentionBytes))}) · Est. overage storage cost: <strong>${esc(formatUsd(artifacts.estimatedMonthlyStorageUsd))}/mo</strong></p>
        <table>
          <thead><tr><th>Artifact Name</th><th class="r">Count</th><th class="r">Total Size</th><th class="r">Max Retention</th></tr></thead>
          <tbody>
            ${artifacts.byName
              .map(
                (a) => `<tr>
                <td><code>${esc(a.name)}</code></td>
                <td class="r">${a.count}</td>
                <td class="r">${esc(formatBytes(a.bytes))}</td>
                <td class="r"><span class="pill ${a.maxRetentionDays > 14 ? "yellow" : "green"}">${a.maxRetentionDays}d</span></td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>`
      }
    </div>
  </section>

  <!-- TAB 4: BOTTLENECKS & QUEUE -->
  <section class="panel" id="tab-bottlenecks">
    <div class="card" style="margin-bottom:18px">
      <h2>Slowest CI Steps (Cumulative Wall-Clock Time)</h2>
      ${
        reliability.slowestSteps.length === 0
          ? `<div class="empty-note">No step timing data found in window.</div>`
          : `<table>
          <thead><tr><th>Job › Step</th><th class="r">Runs</th><th class="r">p50</th><th class="r">p95</th><th class="r">Total</th><th>Weight</th><th class="r">Fail%</th></tr></thead>
          <tbody>
            ${reliability.slowestSteps
              .map(
                (s) => `<tr>
                <td><strong>${esc(s.jobName)}</strong> › ${esc(s.stepName)}</td>
                <td class="r">${s.executions}</td>
                <td class="r">${esc(formatDuration(s.p50Seconds))}</td>
                <td class="r">${esc(formatDuration(s.p95Seconds))}</td>
                <td class="r">${esc(formatMinutes(s.totalMinutes))}</td>
                <td style="width:120px"><span class="wf-bar" style="width:${Math.max(4, Math.round((s.totalMinutes / maxStepMin) * 100))}%"></span></td>
                <td class="r">${s.failureRate > 0 ? `<span class="pill red">${esc(formatPct(s.failureRate))}</span>` : "0%"}</td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>`
      }
    </div>

    <div class="card">
      <h2>Runner Queue Wait Time by Tier</h2>
      ${
        !(trends?.queue?.byTier || []).length
          ? `<div class="empty-note">No runner queue latency samples available.</div>`
          : `<table>
          <thead><tr><th>Runner Tier</th><th class="r">Jobs</th><th class="r">p50 Queue Wait</th><th class="r">p95 Queue Wait</th><th class="r">Max Wait</th></tr></thead>
          <tbody>
            ${trends.queue.byTier
              .map(
                (q) => `<tr>
                <td><code>${esc(q.tier)}</code></td>
                <td class="r">${q.jobs}</td>
                <td class="r">${esc(formatDuration(q.p50Seconds))}</td>
                <td class="r"><strong>${esc(formatDuration(q.p95Seconds))}</strong></td>
                <td class="r">${esc(formatDuration(q.maxSeconds))}</td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>`
      }
    </div>
  </section>

  <!-- TAB 5: YAML STATIC FINDINGS -->
  <section class="panel" id="tab-yaml">
    <div class="card">
      <h2>Workflow YAML Static Findings (${yaml.scannedFiles} file(s) scanned)</h2>
      <p style="font-size:13px;color:var(--muted)">Tip: Run <code>gh-actions-audit fix-yaml --apply</code> to auto-fix concurrency, timeouts, artifact retention, and overprovisioned lint runners safely while preserving comments.</p>
      ${
        yaml.findings.length === 0
          ? `<div class="empty-note">✓ Zero workflow YAML anti-patterns detected!</div>`
          : yaml.findings
              .map(
                (f) => `<div class="rec-card">
                <div class="rec-head">
                  <div class="rec-title"><span class="pill ${esc(f.severity)}">${esc(f.severity)}</span><code>${esc(f.file)}:${f.line}</code><span>${esc(f.title)}</span></div>
                </div>
                <div class="rec-impact" style="margin-left:0">${esc(f.detail)}</div>
                ${f.yamlFix ? `<pre>${esc(f.yamlFix)}</pre>` : ""}
              </div>`
              )
              .join("")
      }
    </div>
  </section>

  <footer>Generated locally by <strong>gh-actions-audit</strong> v${esc(meta.version)} · Zero external infrastructure · 100% offline HTML report</footer>
</div>

<script>
const AUDIT = ${safeJsonForScript(simData)};

// Tabs
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    const target = document.getElementById('tab-' + btn.dataset.tab);
    if (target) target.classList.add('active');
  });
});

// Theme toggle
document.getElementById('themeBtn').addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme');
  document.documentElement.setAttribute('data-theme', cur === 'light' ? 'dark' : 'light');
});

// What-If Savings Simulator
function recalcSim() {
  let rawUsd = 0, rawMin = 0;
  document.querySelectorAll('.sim-check').forEach((cb) => {
    if (cb.checked) {
      const item = AUDIT.items[Number(cb.dataset.idx)];
      if (item) { rawUsd += item.usd || 0; rawMin += item.min || 0; }
    }
  });
  const saveUsd = Math.min(rawUsd, AUDIT.baseMonthlyUsd * 0.75);
  const saveMin = Math.min(rawMin, Math.round(AUDIT.baseMonthlyMinutes * 0.75));
  const newBill = Math.max(0, AUDIT.baseMonthlyUsd - saveUsd);
  const fmtUsd = (n) => '$' + n.toFixed(2);
  document.getElementById('simNewBill').textContent = fmtUsd(newBill) + '/mo';
  document.getElementById('simMonthlySave').textContent = '~' + fmtUsd(saveUsd) + '/mo';
  document.getElementById('simAnnualSave').textContent = '~' + fmtUsd(saveUsd * 12) + '/yr';
  document.getElementById('simMinSave').textContent = '~' + Math.round(saveMin) + 'm';
}
document.querySelectorAll('.sim-check').forEach((cb) => cb.addEventListener('change', recalcSim));

// Copy buttons
document.querySelectorAll('.copy-mini').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const pre = document.getElementById('yaml-snip-' + btn.dataset.copyIdx);
    if (!pre) return;
    try {
      await navigator.clipboard.writeText(pre.textContent || '');
      const prev = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = prev; }, 1400);
    } catch {}
  });
});

document.getElementById('copyMdBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  try {
    await navigator.clipboard.writeText(AUDIT.markdown || '');
    btn.textContent = 'Copied Markdown!';
    setTimeout(() => { btn.textContent = 'Copy Markdown Report'; }, 1600);
  } catch {}
});
</script>
</body>
</html>
`;
}

/**
 * Renders an interactive HTML FinOps Leaderboard for `gh-actions-audit org --format html`.
 */
export function renderOrgHtmlReport(orgReport) {
  const s = orgReport.summary;
  const maxSpend = Math.max(...orgReport.repos.map((r) => r.monthlyCostUsd), 1);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>gh-actions-audit org — ${esc(orgReport.meta.org)}</title>
<style>
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:#0b101b; color:#e5edf7; }
  .wrap { max-width:1120px; margin:0 auto; padding:28px 20px 60px; }
  h1 { margin:0 0 6px; font-size:22px; }
  .sub { color:#8fa1bc; font-size:13px; margin-bottom:20px; }
  .kpis { display:grid; grid-template-columns:repeat(4,1fr); gap:12px; margin-bottom:22px; }
  @media (max-width:760px) { .kpis { grid-template-columns:1fr 1fr; } }
  .kpi { background:#161f31; border:1px solid #263248; border-radius:12px; padding:16px; }
  .kpi .lbl { font-size:12px; color:#8fa1bc; }
  .kpi .val { font-size:24px; font-weight:800; margin-top:4px; }
  .card { background:#161f31; border:1px solid #263248; border-radius:14px; padding:18px 20px; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th { text-align:left; padding:10px; color:#8fa1bc; border-bottom:1px solid #263248; font-size:12px; }
  th.r, td.r { text-align:right; }
  td { padding:11px 10px; border-bottom:1px solid #263248; }
  tr:last-child td { border-bottom:none; }
  .bar { height:8px; border-radius:999px; background:#38bdf8; display:inline-block; }
  .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:700; }
  .red { background:rgba(239,68,68,.18); color:#ef4444; }
  .yellow { background:rgba(245,158,11,.18); color:#f59e0b; }
  .green { background:rgba(16,185,129,.18); color:#10b981; }
  .issue { font-size:12px; color:#8fa1bc; margin-top:3px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>GitHub Organization Actions FinOps Leaderboard · ${esc(orgReport.meta.org)}</h1>
  <div class="sub">${orgReport.meta.reposAudited} active repositories audited (last ${orgReport.meta.days}d)</div>
  <div class="kpis">
    <div class="kpi"><div class="lbl">Org Avg Health Score</div><div class="val" style="color:${scoreColor(s.avgHealthScore)}">${s.avgHealthScore}/100</div></div>
    <div class="kpi"><div class="lbl">Private CI Spend / mo</div><div class="val">${esc(formatUsd(s.privateMonthlyCostUsd))}</div></div>
    <div class="kpi"><div class="lbl">Est. Annual Savings</div><div class="val" style="color:#10b981">~${esc(formatUsd(s.annualizedSavingsUsd))}/yr</div></div>
    <div class="kpi"><div class="lbl">Repos Thrashing 10 GB Cache</div><div class="val" style="color:${s.thrashingReposCount ? "#ef4444" : "#10b981"}">${s.thrashingReposCount}</div></div>
  </div>
  <div class="card">
    <table>
      <thead><tr><th>Repository</th><th>Health</th><th class="r">Spend / mo</th><th>Share</th><th class="r">Round%</th><th class="r">Cache</th><th class="r">Est. Save/mo</th></tr></thead>
      <tbody>
        ${orgReport.repos
          .map(
            (r) => `<tr>
            <td><strong>${esc(r.repo)}</strong><div class="issue">${esc(r.topIssue)}</div></td>
            <td><span class="pill ${r.healthScore >= 80 ? "green" : r.healthScore >= 55 ? "yellow" : "red"}">${esc(r.grade)} (${r.healthScore})</span></td>
            <td class="r"><strong>${esc(formatUsd(r.monthlyCostUsd))}</strong></td>
            <td style="width:110px"><span class="bar" style="width:${Math.max(4, Math.round((r.monthlyCostUsd / maxSpend) * 100))}%"></span></td>
            <td class="r">${esc(formatPct(r.roundingWastePct))}</td>
            <td class="r">${r.cacheThrashing ? `<span class="pill red">${esc(formatPct(r.cacheUtilizationPct))}</span>` : esc(formatPct(r.cacheUtilizationPct))}</td>
            <td class="r" style="color:#10b981"><strong>${esc(formatUsd(r.estimatedMonthlySavingsUsd))}</strong></td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>
  </div>
</div>
</body>
</html>
`;
}
