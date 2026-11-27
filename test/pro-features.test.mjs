import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compareReports, renderCompareMarkdown, renderCompareTerminal } from "../src/analyzers/compare.mjs";
import { analyzeArtifacts, analyzeTrendsAndQueue, computeHealthScore } from "../src/analyzers/health.mjs";
import { analyzeWorkflowFiles } from "../src/analyzers/yaml.mjs";
import { fixWorkflowContent } from "../src/fixer/yaml-fixer.mjs";
import { evaluatePolicyGates, runAudit, runOrgAudit } from "../src/index.mjs";
import { renderHtmlReport, renderOrgHtmlReport } from "../src/reporters/html.mjs";
import { renderSarifReport } from "../src/reporters/sarif.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const BIN_PATH = path.join(PROJECT_ROOT, "bin", "gh-actions-audit.mjs");

test("health, trends, queue latency & artifacts analyzers work accurately", async () => {
  const report = await runAudit({ demo: true });

  assert.ok(report.health.score >= 0 && report.health.score <= 100);
  assert.ok(["A+", "A", "B+", "B", "C+", "C", "D", "F"].includes(report.health.grade));
  assert.equal(report.health.pillars.billing.max, 30);
  assert.equal(report.health.pillars.cache.max, 25);
  assert.equal(report.health.pillars.reliability.max, 25);
  assert.equal(report.health.pillars.hygiene.max, 20);

  // Demo has 14 days of daily trend + day 3 macOS spike
  assert.ok(report.trends.daily.length >= 10);
  assert.ok(report.trends.spikes.length >= 1);
  assert.ok(report.trends.queue.p95Seconds >= 30);
  assert.ok(report.trends.queue.byTier.some((t) => t.tier === "macos"));

  // Demo has 12 active 90-day artifacts (~2.3 GB)
  assert.equal(report.artifacts.available, true);
  assert.equal(report.artifacts.activeCount, 12);
  assert.equal(report.artifacts.longRetentionCount, 12);
  assert.ok(report.artifacts.totalBytes > 2 * 1024 ** 3);

  // Policy gate on Health Score floor
  const gateFails = evaluatePolicyGates(report, { failOnScoreBelow: 95 });
  assert.equal(gateFails.length, 1);
  assert.ok(gateFails[0].includes("CI Health Score"));
});

test("new YAML rules catch duplicate push+PR triggers, 90d artifacts, uncached Docker, and @main refs", () => {
  const riskyYaml = `name: Double Trigger CI
on:
  push:
  pull_request:

jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
      - uses: docker/build-push-action@v6
        with:
          push: false
      - uses: some-org/custom-action@main
      - uses: actions/upload-artifact@v4
        with:
          name: dist
          path: dist/
`;

  const res = analyzeWorkflowFiles([{ filename: "risky.yml", path: "risky.yml", content: riskyYaml }]);
  const rules = new Set(res.findings.map((f) => f.ruleId));
  assert.ok(rules.has("duplicate-push-pr-trigger"));
  assert.ok(rules.has("artifact-default-retention"));
  assert.ok(rules.has("docker-no-build-cache"));
  assert.ok(rules.has("mutable-branch-action-ref"));
});

test("yaml auto-fixer: surgically fixes workflows, preserves comments, and is idempotent", () => {
  const original = `# Top-level team comment — must stay intact!
name: Team CI
on:
  push:
    branches: [main]
  pull_request:

jobs:
  # Linting job comment
  lint:
    runs-on: macos-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm run lint
      - uses: actions/upload-artifact@v4
        with:
          name: lint-logs
          path: logs/
`;

  const pass1 = fixWorkflowContent(original, "ci.yml", { timeoutMinutes: 12, retentionDays: 5 });
  assert.equal(pass1.changed, true);
  assert.ok(pass1.appliedFixes.length >= 5);
  assert.ok(pass1.updatedContent.includes("# Top-level team comment — must stay intact!"));
  assert.ok(pass1.updatedContent.includes("# Linting job comment"));
  assert.ok(pass1.updatedContent.includes("cancel-in-progress: true"));
  assert.ok(pass1.updatedContent.includes("timeout-minutes: 12"));
  assert.ok(pass1.updatedContent.includes("runs-on: ubuntu-slim"));
  assert.ok(pass1.updatedContent.includes("cache: 'npm'"));
  assert.ok(pass1.updatedContent.includes("retention-days: 5"));
  assert.ok(pass1.diff.includes("--- a/ci.yml"));
  assert.ok(pass1.diff.includes("+++ b/ci.yml"));

  // Second pass must be completely idempotent (zero auto-fixable issues remaining!)
  const pass2 = fixWorkflowContent(pass1.updatedContent, "ci.yml", { timeoutMinutes: 12, retentionDays: 5 });
  assert.equal(pass2.changed, false);
  assert.equal(pass2.appliedFixes.length, 0);
});

test("compare engine: computes before-vs-after ROI, health score delta, and markdown proof", async () => {
  const before = await runAudit({ demo: true });
  // Simulate an optimized "after" snapshot
  const after = structuredClone(before);
  after.meta.generatedAt = "2026-12-11T12:00:00Z";
  after.health.score = 92;
  after.health.grade = "A";
  after.spend.totals.projectedMonthlyCostUsd = 4.1;
  after.spend.totals.projectedMonthlyBilledMinutes = 260;
  after.spend.totals.roundingWastePct = 0.09;
  after.cache.utilizationPct = 0.28;
  after.cache.usageBytes = Math.round(2.8 * 1024 ** 3);
  after.cache.neverReused.bytes = 0;
  after.reliability.flakiness.wastedMinutes = 0;
  after.yaml.findings = [];

  const cmp = compareReports(before, after);
  assert.ok(cmp.metrics.healthScore.diff > 30);
  assert.ok(cmp.annualizedSavingsUsd > 100);
  assert.ok(cmp.annualizedMinutesSaved > 4000);

  const term = renderCompareTerminal(cmp);
  assert.ok(term.includes("Verified Annualized Impact"));
  const md = renderCompareMarkdown(cmp);
  assert.ok(md.includes("# GitHub Actions Optimization Proof"));
});

test("HTML dashboard & SARIF exporter: valid output, XSS escaping, and SARIF 2.1.0 schema", async () => {
  const report = await runAudit({ demo: true });
  // Inject XSS payload into repo name to prove safe HTML & script escaping
  report.meta.repo = 'evil/<script>alert("xss")</script>';

  const html = renderHtmlReport(report);
  assert.ok(html.startsWith("<!DOCTYPE html>"));
  assert.ok(html.includes("Interactive What-If Savings Simulator"));
  assert.ok(html.includes("trend-svg"));
  assert.ok(!html.includes('<script>alert("xss")</script>'));
  assert.ok(html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"));

  const sarifRaw = renderSarifReport(report.yaml, report.meta);
  const sarif = JSON.parse(sarifRaw);
  assert.equal(sarif.version, "2.1.0");
  assert.equal(sarif.runs[0].tool.driver.name, "gh-actions-audit");
  assert.ok(sarif.runs[0].results.length > 0);
  assert.ok(sarif.runs[0].tool.driver.rules.length > 0);
});

test("org auditor & CLI commands: org --demo, fix-yaml, compare, html, sarif, and score gate", async () => {
  const orgDemo = await runOrgAudit({ demo: true });
  assert.equal(orgDemo.meta.org, "acme");
  assert.equal(orgDemo.repos.length, 6);
  assert.ok(orgDemo.summary.annualizedSavingsUsd > 3000);

  const orgHtml = renderOrgHtmlReport(orgDemo);
  assert.ok(orgHtml.includes("GitHub Organization Actions FinOps Leaderboard"));

  // CLI smoke: org --demo (terminal + markdown + html)
  const orgCli = execFileSync(process.execPath, [BIN_PATH, "org", "--demo"], { encoding: "utf8" });
  assert.ok(orgCli.includes("acme/mobile-ios-sdk"));

  // CLI smoke: --demo --format html & --format sarif
  const htmlCli = execFileSync(process.execPath, [BIN_PATH, "--demo", "--format", "html"], { encoding: "utf8" });
  assert.ok(htmlCli.includes("gh-actions-audit · acme/cloud-platform"));

  const sarifCli = execFileSync(process.execPath, [BIN_PATH, "--demo", "--format", "sarif"], { encoding: "utf8" });
  assert.equal(JSON.parse(sarifCli).version, "2.1.0");

  // CLI smoke: fix-yaml --apply + compare on temp files
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-actions-audit-pro-"));
  try {
    const wfPath = path.join(tmpDir, "ci.yml");
    fs.writeFileSync(
      wfPath,
      "name: CI\non: [pull_request]\njobs:\n  lint:\n    runs-on: macos-latest\n    steps:\n      - uses: actions/checkout@v4\n"
    );
    const fixOut = execFileSync(process.execPath, [BIN_PATH, "fix", tmpDir, "--apply", "--no-color"], {
      encoding: "utf8",
    });
    assert.ok(fixOut.includes("[APPLIED]"));
    const updated = fs.readFileSync(wfPath, "utf8");
    assert.ok(updated.includes("runs-on: ubuntu-slim"));
    assert.ok(updated.includes("cancel-in-progress: true"));

    // Compare two JSON snapshots via CLI
    const snapA = path.join(tmpDir, "before.json");
    const snapB = path.join(tmpDir, "after.json");
    execFileSync(process.execPath, [BIN_PATH, "--demo", "--format", "json", "--out", snapA]);
    const parsedA = JSON.parse(fs.readFileSync(snapA, "utf8"));
    parsedA.spend.totals.projectedMonthlyCostUsd = 5.0;
    parsedA.health.score = 88;
    parsedA.health.grade = "B+";
    fs.writeFileSync(snapB, JSON.stringify(parsedA));

    const cmpOut = execFileSync(process.execPath, [BIN_PATH, "compare", snapA, snapB, "--format", "markdown"], {
      encoding: "utf8",
    });
    assert.ok(cmpOut.includes("Verified Impact"));

    // --fail-on-score-below exits 2
    let scoreExit = 0;
    try {
      execFileSync(process.execPath, [BIN_PATH, "--demo", "--no-color", "--fail-on-score-below", "90"], {
        stdio: "pipe",
      });
    } catch (err) {
      scoreExit = err.status;
    }
    assert.equal(scoreExit, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
