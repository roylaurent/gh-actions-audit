#!/usr/bin/env node
/**
 * gh-actions-audit CLI entry point.
 * Works as:
 *   - `gh actions-audit` (via `gh extension install`)
 *   - `npx gh-actions-audit` / `gh-actions-audit`
 *   - Composite GitHub Action (`action.yml`)
 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { compareReports, renderCompareMarkdown, renderCompareTerminal } from "../src/analyzers/compare.mjs";
import { renderOrgMarkdown, renderOrgTerminal } from "../src/analyzers/org.mjs";
import { analyzeWorkflowFiles, loadLocalWorkflows } from "../src/analyzers/yaml.mjs";
import { runFixWorkflows } from "../src/fixer/yaml-fixer.mjs";
import { evaluatePolicyGates, runAudit, runOrgAudit, runPruneCaches, VERSION } from "../src/index.mjs";
import { renderHtmlReport, renderOrgHtmlReport } from "../src/reporters/html.mjs";
import { renderJsonReport } from "../src/reporters/json.mjs";
import { renderMarkdownReport } from "../src/reporters/markdown.mjs";
import { renderSarifReport } from "../src/reporters/sarif.mjs";
import { renderTerminalReport } from "../src/reporters/terminal.mjs";
import { formatBytes } from "../src/utils.mjs";

const HELP_TEXT = `
gh-actions-audit v${VERSION}
Zero-infra GitHub Actions FinOps, cache thrashing, queue latency & YAML optimizer.

30-SECOND QUICK START
  gh-actions-audit --demo                               Preview full CLI audit (no auth)
  gh-actions-audit --demo --format html --out ci.html   Generate interactive FinOps dashboard
  gh-actions-audit                                      Audit current repo (auto repo & auth)
  gh-actions-audit fix-yaml                             Preview safe auto-fixes for workflows
  gh-actions-audit org --demo                           Preview cross-repo Org leaderboard

COMMANDS (aliases)
  audit (default)              Full repo audit: Health Score, spend, rounding, cache, queue & YAML
  org <org-name>               Organization-wide FinOps leaderboard across active repositories
  fix-yaml (fix) [dir]         Surgically auto-fix workflow YAML anti-patterns (dry-run / --apply)
  lint-yaml (lint) [dir]       Offline static check on local .github/workflows (terminal/json/sarif)
  compare (diff) <a.json> <b.json>  Before-vs-after ROI proof comparing two JSON audit snapshots
  prune-caches (prune) [repo]  List (or delete with --apply) stale & never-reused caches

COMMON OPTIONS
  -r, --repo <owner/repo>       Target repository (defaults to local git origin/upstream)
  -d, --days <n>                Days of workflow runs to analyze (default: 14)
      --max-runs <n>            Max workflow runs to inspect (default: 100)
      --top <n>                 Max active org repos to audit in \`org\` command (default: 15)
  -b, --branch <name>           Filter runs to a single branch
      --deep-logs               Sample job logs for empirical cache hit/miss rate
      --max-logs <n>            Max job logs to fetch in --deep-logs (default: 15)
  -f, --format <fmt>            Output: terminal | markdown | json | html | sarif
  -o, --out <file>              Write primary report output to a file
      --json-out <file>         Also save full JSON snapshot to a file
      --html-out <file>         Also save interactive single-file HTML dashboard
      --sarif-out <file>        Also save SARIF 2.1.0 report for GitHub Code Scanning

WORKFLOW, CACHE & PRICING OPTIONS
      --workflows-dir <path>    Local workflows directory (default: .github/workflows)
      --remote-workflows        Fetch .github/workflows from GitHub API instead of local disk
      --cache-limit-gb <n>      Repository cache storage cap in GB (default: 10)
      --older-than <days>       Stale cache threshold in days (default: 5)
      --timeout <minutes>       Default timeout-minutes for \`fix-yaml\` (default: 15)
      --retention <days>        Default artifact retention-days for \`fix-yaml\` (default: 7)
      --apply                   Write changes in \`fix-yaml\` or delete in \`prune-caches\`
      --legacy-rates            Use pre-2026 per-minute pricing rates
      --rates <file.json>       Custom per-minute runner rates JSON override

CI POLICY GATES & DISPLAY
      --fail-on-cache-pct <n>   Exit 2 if cache utilization >= n%
      --fail-on-waste-usd <n>   Exit 2 if est. monthly waste >= $n/mo
      --fail-on-score-below <n> Exit 2 if CI Health Score < n (0-100)
      --fail-on-high            Exit 2 if high-severity YAML findings exist (lint-yaml)
      --token <pat>             GitHub token (defaults to GH_TOKEN / GITHUB_TOKEN / gh auth)
      --api-url <url>           GitHub Enterprise API URL (or set GH_HOST)
      --demo                    Run with realistic sample data (zero API calls)
      --no-color                Disable ANSI colors
  -q, --quiet                   Suppress live progress messages on stderr
  -v, --version                 Print version
  -h, --help                    Show this help message
`.trim();

function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      repo: { type: "string", short: "r" },
      days: { type: "string", short: "d", default: "14" },
      "max-runs": { type: "string", default: "100" },
      top: { type: "string", default: "15" },
      branch: { type: "string", short: "b" },
      "deep-logs": { type: "boolean", default: false },
      "max-logs": { type: "string", default: "15" },
      "workflows-dir": { type: "string", default: ".github/workflows" },
      "remote-workflows": { type: "boolean", default: false },
      "cache-limit-gb": { type: "string", default: "10" },
      "older-than": { type: "string", default: "5" },
      timeout: { type: "string", default: "15" },
      retention: { type: "string", default: "7" },
      format: { type: "string", short: "f", default: "terminal" },
      out: { type: "string", short: "o" },
      "json-out": { type: "string" },
      "html-out": { type: "string" },
      "sarif-out": { type: "string" },
      token: { type: "string" },
      "api-url": { type: "string" },
      "legacy-rates": { type: "boolean", default: false },
      rates: { type: "string" },
      "fail-on-cache-pct": { type: "string", default: "0" },
      "fail-on-waste-usd": { type: "string", default: "0" },
      "fail-on-score-below": { type: "string", default: "0" },
      "fail-on-high": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      demo: { type: "boolean", default: false },
      "no-color": { type: "boolean", default: false },
      quiet: { type: "boolean", short: "q", default: false },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  return { values, positionals };
}

function parsePositiveNumber(raw, flagName, allowZero = false) {
  const n = Number(raw);
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) {
    throw new Error(
      `Invalid value for ${flagName}: "${raw}" (expected a ${allowZero ? "non-negative" : "positive"} number)`
    );
  }
  return n;
}

function makeProgressReporter(quiet) {
  const enabled = !quiet && Boolean(process.stderr.isTTY);
  let lastLen = 0;
  return {
    update(msg) {
      if (!enabled) return;
      const padded = msg.length < lastLen ? msg + " ".repeat(lastLen - msg.length) : msg;
      lastLen = msg.length;
      process.stderr.write(`\r  ⏳ ${padded}`);
    },
    clear() {
      if (!enabled || lastLen === 0) return;
      process.stderr.write(`\r${" ".repeat(lastLen + 6)}\r`);
      lastLen = 0;
    },
  };
}

function colorizeDiff(diff, useColor) {
  if (!useColor) return diff;
  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---")) return `\x1b[1m${line}\x1b[0m`;
      if (line.startsWith("@@")) return `\x1b[36m${line}\x1b[0m`;
      if (line.startsWith("+")) return `\x1b[32m${line}\x1b[0m`;
      if (line.startsWith("-")) return `\x1b[31m${line}\x1b[0m`;
      return line;
    })
    .join("\n");
}

function writeOrPrint(text, outPath) {
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, text, "utf8");
  } else {
    process.stdout.write(text);
  }
}

async function handleLintYaml(targetDir, values) {
  const dir = targetDir || values["workflows-dir"] || ".github/workflows";
  const resolved = path.resolve(dir);
  const files = loadLocalWorkflows(resolved);
  const result = analyzeWorkflowFiles(files);
  const fmt = String(values.format || "terminal").toLowerCase();

  if (values["sarif-out"]) {
    writeOrPrint(renderSarifReport(result, { version: VERSION }), values["sarif-out"]);
  }

  if (fmt === "sarif") {
    writeOrPrint(renderSarifReport(result, { version: VERSION }), values.out);
  } else if (fmt === "json") {
    writeOrPrint(JSON.stringify({ directory: resolved, ...result }, null, 2) + "\n", values.out);
  } else {
    const lines = [];
    lines.push(`gh-actions-audit lint-yaml — ${resolved} (${result.scannedFiles} workflow file(s))`);
    lines.push("─".repeat(72));
    if (result.scannedFiles === 0) {
      lines.push("No .yml or .yaml workflow files found.");
      lines.push("Tip: Pass a custom path like `gh-actions-audit lint-yaml path/to/.github/workflows`.");
    } else if (result.findings.length === 0) {
      lines.push("✓ No workflow cost/cache/reliability anti-patterns found.");
    } else {
      for (const f of result.findings) {
        lines.push(`[${f.severity.toUpperCase()}] ${f.file}:${f.line} — ${f.title}`);
        lines.push(`  ${f.detail}`);
        if (f.yamlFix) {
          lines.push("  Suggested fix:");
          for (const l of f.yamlFix.split("\n")) lines.push(`    ${l}`);
        }
        lines.push("");
      }
      lines.push(`Found ${result.findings.length} optimization finding(s).`);
      lines.push("Tip: Run `gh-actions-audit fix-yaml` to preview safe automatic patches.");
    }
    writeOrPrint(lines.join("\n") + "\n", values.out);
  }

  if (values["fail-on-high"]) {
    const highCount = result.findings.filter((f) => f.severity === "high").length;
    if (highCount > 0) {
      console.error(`Policy Gate Failed: Found ${highCount} high-severity workflow YAML finding(s).`);
      return 2;
    }
  }
  return 0;
}

async function handleFixYaml(targetDir, values) {
  const dir = targetDir || values["workflows-dir"] || ".github/workflows";
  const resolved = path.resolve(dir);
  const files = loadLocalWorkflows(resolved);
  const timeoutMinutes = parsePositiveNumber(values.timeout, "--timeout");
  const retentionDays = parsePositiveNumber(values.retention, "--retention");

  const result = runFixWorkflows(files, {
    apply: values.apply,
    timeoutMinutes,
    retentionDays,
  });

  if (values.format === "json") {
    writeOrPrint(JSON.stringify({ directory: resolved, ...result }, null, 2) + "\n", values.out);
    return 0;
  }

  const useColor = !values["no-color"] && Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && !values.out;
  const lines = [];
  lines.push(
    `gh-actions-audit fix-yaml — ${resolved} (${result.scannedFiles} file(s)) ${result.applied ? "[APPLIED]" : "[DRY RUN]"}`
  );
  lines.push("─".repeat(76));

  if (result.scannedFiles === 0) {
    lines.push("No .yml or .yaml workflow files found.");
  } else if (result.totalApplied === 0) {
    lines.push("✓ No auto-fixable issues found.");
  } else {
    lines.push(
      `${result.applied ? "Applied" : "Ready to apply"} ${result.totalApplied} safe fix(es) across ${result.filesChanged} file(s):`
    );
    lines.push("");
    for (const f of result.files) {
      if (!f.changed) continue;
      lines.push(`File: ${f.filename}`);
      for (const fix of f.appliedFixes) {
        lines.push(`  • ${fix.description}`);
      }
      if (f.diff) {
        lines.push("");
        lines.push(colorizeDiff(f.diff, useColor));
      }
      lines.push("");
    }
    if (!result.applied) {
      lines.push("Run again with `--apply` to write these patches safely to disk.");
    }
  }

  if (result.totalManual > 0) {
    lines.push("");
    lines.push(`Remaining manual-review findings (${result.totalManual}):`);
    for (const f of result.files) {
      for (const m of f.manualFindings) {
        lines.push(`  [${m.severity.toUpperCase()}] ${m.file}:${m.line} — ${m.title}`);
      }
    }
  }

  writeOrPrint(lines.join("\n") + "\n", values.out);
  return 0;
}

async function handleCompare(beforePath, afterPath, values) {
  if (!beforePath || !afterPath) {
    throw new Error("Usage: `gh-actions-audit compare <before.json> <after.json> [--format terminal|markdown|json]`");
  }
  const before = JSON.parse(fs.readFileSync(path.resolve(beforePath), "utf8"));
  const after = JSON.parse(fs.readFileSync(path.resolve(afterPath), "utf8"));
  const cmp = compareReports(before, after);
  const fmt = String(values.format || "terminal").toLowerCase();

  let output;
  if (fmt === "json") output = JSON.stringify(cmp, null, 2) + "\n";
  else if (fmt === "markdown" || fmt === "md") output = renderCompareMarkdown(cmp);
  else output = renderCompareTerminal(cmp);

  writeOrPrint(output, values.out);
  return 0;
}

async function handleOrg(orgArg, values, progress) {
  const days = parsePositiveNumber(values.days, "--days");
  const top = parsePositiveNumber(values.top, "--top");
  const maxRuns = parsePositiveNumber(values["max-runs"], "--max-runs");
  const cacheLimitGb = parsePositiveNumber(values["cache-limit-gb"], "--cache-limit-gb");

  let orgReport;
  try {
    orgReport = await runOrgAudit({
      org: orgArg,
      top,
      days,
      maxRuns: Math.min(maxRuns, 60),
      token: values.token,
      apiUrl: values["api-url"],
      legacyRates: values["legacy-rates"],
      ratesFile: values.rates || null,
      cacheLimitGb,
      demo: values.demo,
      onProgress: (m) => progress.update(m),
    });
  } finally {
    progress.clear();
  }

  if (values["json-out"]) writeOrPrint(renderJsonReport(orgReport), values["json-out"]);
  if (values["html-out"]) writeOrPrint(renderOrgHtmlReport(orgReport), values["html-out"]);

  const fmt = String(values.format || "terminal").toLowerCase();
  let output;
  if (fmt === "json") output = renderJsonReport(orgReport);
  else if (fmt === "markdown" || fmt === "md") output = renderOrgMarkdown(orgReport);
  else if (fmt === "html") output = renderOrgHtmlReport(orgReport);
  else output = renderOrgTerminal(orgReport);

  writeOrPrint(output, values.out);
  return 0;
}

async function handlePruneCaches(repoPositional, values, progress) {
  const staleDays = parsePositiveNumber(values["older-than"], "--older-than");
  const cacheLimitGb = parsePositiveNumber(values["cache-limit-gb"], "--cache-limit-gb");

  let result;
  try {
    result = await runPruneCaches({
      repo: values.repo || repoPositional,
      token: values.token,
      apiUrl: values["api-url"],
      apply: values.apply,
      staleDays,
      cacheLimitGb,
      demo: values.demo,
      onProgress: (m) => progress.update(m),
    });
  } finally {
    progress.clear();
  }

  if (values.format === "json") {
    writeOrPrint(JSON.stringify(result, null, 2) + "\n", values.out);
    return 0;
  }

  const lines = [];
  lines.push(
    `gh-actions-audit prune-caches — ${result.repo}${result.demo ? " [DEMO]" : ""}${result.applied ? " [APPLIED]" : " [DRY RUN]"}`
  );
  lines.push("─".repeat(72));

  if (result.candidates.length === 0) {
    lines.push(`✓ No stale (>=${staleDays}d) or write-only PR caches eligible for safe pruning.`);
  } else {
    lines.push(
      `${result.applied ? "Deleted" : "Found"} ${result.candidates.length} candidate cache(s) (${formatBytes(result.reclaimedBytes)} reclaimable):`
    );
    lines.push("");
    for (const c of result.candidates.slice(0, 25)) {
      lines.push(`  • #${c.id}  ${formatBytes(c.sizeBytes).padStart(9)}  ${c.key}`);
      lines.push(`    Reason: ${c.reason}`);
    }
    if (result.candidates.length > 25) {
      lines.push(`  … and ${result.candidates.length - 25} more.`);
    }
    if (!result.applied) {
      lines.push("");
      lines.push("Safe manual cleanup commands (or re-run with `--apply`):");
      for (const c of result.candidates.slice(0, 5)) {
        lines.push(`  gh api -X DELETE /repos/${result.repo}/actions/caches/${c.id}`);
      }
    }
  }
  writeOrPrint(lines.join("\n") + "\n", values.out);
  return 0;
}

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}\nRun \`gh-actions-audit --help\` for usage.`);
    process.exit(1);
  }

  const { values, positionals } = parsed;

  if (values.help) {
    console.log(HELP_TEXT);
    return;
  }
  if (values.version) {
    console.log(VERSION);
    return;
  }

  const progress = makeProgressReporter(values.quiet);
  const sub = positionals[0];

  if (sub === "lint-yaml" || sub === "lint") {
    process.exit(await handleLintYaml(positionals[1], values));
  }
  if (sub === "fix-yaml" || sub === "fix") {
    process.exit(await handleFixYaml(positionals[1], values));
  }
  if (sub === "compare" || sub === "diff") {
    process.exit(await handleCompare(positionals[1], positionals[2], values));
  }
  if (sub === "org") {
    process.exit(await handleOrg(positionals[1], values, progress));
  }
  if (sub === "prune-caches" || sub === "prune") {
    process.exit(await handlePruneCaches(positionals[1], values, progress));
  }

  const repoPositional = sub === "audit" ? positionals[1] : sub;
  const format = String(values.format || "terminal").toLowerCase();
  if (!["terminal", "markdown", "md", "json", "html", "sarif"].includes(format)) {
    throw new Error(`Unsupported --format "${format}". Choose terminal, markdown, json, html, or sarif.`);
  }

  const days = parsePositiveNumber(values.days, "--days");
  const maxRuns = parsePositiveNumber(values["max-runs"], "--max-runs");
  const maxLogs = parsePositiveNumber(values["max-logs"], "--max-logs");
  const cacheLimitGb = parsePositiveNumber(values["cache-limit-gb"], "--cache-limit-gb");
  const staleDays = parsePositiveNumber(values["older-than"], "--older-than");
  const failOnCachePct = parsePositiveNumber(values["fail-on-cache-pct"], "--fail-on-cache-pct", true);
  const failOnWasteUsd = parsePositiveNumber(values["fail-on-waste-usd"], "--fail-on-waste-usd", true);
  const failOnScoreBelow = parsePositiveNumber(values["fail-on-score-below"], "--fail-on-score-below", true);

  let report;
  try {
    report = await runAudit({
      repo: values.repo || repoPositional,
      days,
      maxRuns,
      branch: values.branch || null,
      token: values.token,
      apiUrl: values["api-url"],
      deepLogs: values["deep-logs"],
      maxLogs,
      workflowsDir: values["workflows-dir"],
      remoteWorkflows: values["remote-workflows"],
      legacyRates: values["legacy-rates"],
      ratesFile: values.rates || null,
      cacheLimitGb,
      staleDays,
      demo: values.demo,
      onProgress: (m) => progress.update(m),
    });
  } finally {
    progress.clear();
  }

  if (values["json-out"]) writeOrPrint(renderJsonReport(report), values["json-out"]);
  if (values["html-out"]) writeOrPrint(renderHtmlReport(report), values["html-out"]);
  if (values["sarif-out"]) writeOrPrint(renderSarifReport(report.yaml, report.meta), values["sarif-out"]);

  let output;
  if (format === "json") output = renderJsonReport(report);
  else if (format === "markdown" || format === "md") output = renderMarkdownReport(report);
  else if (format === "html") output = renderHtmlReport(report);
  else if (format === "sarif") output = renderSarifReport(report.yaml, report.meta);
  else {
    const color = values["no-color"] ? false : undefined;
    output = renderTerminalReport(report, { color });
  }

  writeOrPrint(output, values.out);

  const gateViolations = evaluatePolicyGates(report, {
    failOnCachePct,
    failOnWasteUsd,
    failOnScoreBelow,
  });
  if (gateViolations.length > 0) {
    for (const msg of gateViolations) {
      console.error(`Policy Gate Failed: ${msg}`);
    }
    process.exit(2);
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
