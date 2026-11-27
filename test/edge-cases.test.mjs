import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeCacheLogs, analyzeCaches } from "../src/analyzers/cache.mjs";
import { analyzeSpend } from "../src/analyzers/spend.mjs";
import { analyzeStepsAndReliability } from "../src/analyzers/steps.mjs";
import { analyzeWorkflowFiles } from "../src/analyzers/yaml.mjs";
import { GitHubClient, resolveRepo } from "../src/github-client.mjs";
import { runAudit } from "../src/index.mjs";
import { renderMarkdownReport } from "../src/reporters/markdown.mjs";
import { renderTerminalReport } from "../src/reporters/terminal.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const BIN_PATH = path.join(PROJECT_ROOT, "bin", "gh-actions-audit.mjs");

test("cache log parser: reconciles real GitHub Actions Restore-first / Post-save-last order without double counting", () => {
  const realOrderLog = [
    "2026-11-27T10:00:05.111Z Cache restored from key: Linux-npm-abc12345",
    "2026-11-27T10:00:08.222Z Cache restored from key: Linux-cargo-oldprefix",
    "2026-11-27T10:00:10.333Z Cache not found for input keys: Linux-next-deadbeef",
    "... 200 lines of test output ...",
    "2026-11-27T10:03:00.999Z Post job cleanup.",
    "2026-11-27T10:03:01.001Z Cache hit occurred on the primary key Linux-npm-abc12345, not saving cache.",
    "2026-11-27T10:03:04.500Z Cache saved with key: Linux-next-deadbeef",
  ].join("\n");

  const res = analyzeCacheLogs([{ jobId: 1, jobName: "test", text: realOrderLog }]);
  assert.equal(res.exactHits, 1);
  assert.equal(res.prefixRestores, 1);
  assert.equal(res.misses, 1);
  assert.equal(res.totalLookups, 3);
  assert.equal(res.saves, 1);
  assert.ok(Math.abs(res.hitRate - 2 / 3) < 0.001);
});

test("GitHubClient: handles 302 redirect on job logs without leaking Authorization header and retries transient 503", async () => {
  let blobHeaders = null;
  let repoAttempts = 0;

  const mockFetch = async (url, init = {}) => {
    if (url === "https://api.github.com/repos/org/app") {
      repoAttempts++;
      if (repoAttempts === 1) {
        return { ok: false, status: 503, statusText: "Service Unavailable", headers: new Map(), text: async () => "" };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Map(),
        json: async () => ({ full_name: "org/app", private: false, default_branch: "main" }),
      };
    }

    if (url === "https://api.github.com/repos/org/app/actions/jobs/55/logs") {
      return {
        ok: false,
        status: 302,
        statusText: "Found",
        headers: new Map([["location", "https://blob.actions.example/signed-log-55"]]),
        text: async () => "",
      };
    }

    if (url === "https://blob.actions.example/signed-log-55") {
      blobHeaders = init.headers || {};
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Map(),
        text: async () => "2026-11-27T10:00:00Z Cache restored from key: Linux-npm-abc12345\n",
      };
    }

    return { ok: false, status: 404, statusText: "Not Found", headers: new Map(), text: async () => "" };
  };

  const client = new GitHubClient({ token: "ghp_secret", fetchImpl: mockFetch, maxRetries: 2 });
  const repo = await client.getRepo("org", "app");
  assert.equal(repo.full_name, "org/app");
  assert.equal(repoAttempts, 2);

  const logText = await client.requestText("/repos/org/app/actions/jobs/55/logs");
  assert.ok(logText.includes("Cache restored from key"));
  assert.equal(blobHeaders.Authorization, undefined);
  assert.equal(blobHeaders["X-GitHub-Api-Version"], undefined);
});

test("yaml parser: handles multiline block scalars, setup-go@v5 default cache, and self-hosted macOS lists", () => {
  const workflowYaml = `name: Complex CI
on:
  pull_request:
    paths-ignore:
      - "**.md"

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  go-test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-go@v5
        with:
          go-version: "1.23"
      - name: Run Go tests
        run: |
          go test ./...
          # Fake YAML inside shell script must NOT confuse parser:
          cat <<EOF
          uses: actions/cache@v4
          key: \${{ github.sha }}
          EOF

  node-multiline:
    runs-on:
      - self-hosted
      - macos
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Install and lint
        run: |
          npm ci
          npm run lint
`;

  const res = analyzeWorkflowFiles([{ filename: "complex.yml", path: "complex.yml", content: workflowYaml }]);
  const ruleIds = res.findings.map((f) => f.ruleId);

  // setup-go@v5 caches by default -> MUST NOT flag setup-without-cache
  assert.equal(res.findings.filter((f) => f.jobId === "go-test").length, 0);

  // Fake YAML inside `run: |` heredoc -> MUST NOT trigger volatile-cache-key
  assert.ok(!ruleIds.includes("volatile-cache-key"));

  // Multi-line `runs-on: [self-hosted, macos]` -> MUST NOT flag overprovisioned-os-runner
  assert.ok(!ruleIds.includes("overprovisioned-os-runner"));

  // Multi-line `run: | npm ci` under setup-node without cache -> MUST catch setup-without-cache
  assert.ok(res.findings.some((f) => f.jobId === "node-multiline" && f.ruleId === "setup-without-cache"));
});

test("overlap detection: ignores stale run.updated_at when actual job intervals do not overlap", () => {
  const runs = [
    {
      id: 1,
      name: "CI",
      event: "push",
      head_branch: "main",
      head_sha: "sha1",
      conclusion: "success",
      created_at: "2026-11-27T10:00:00Z",
      run_started_at: "2026-11-27T10:00:00Z",
      updated_at: "2026-11-27T15:00:00Z", // bumped 5 hours later!
    },
    {
      id: 2,
      name: "CI",
      event: "push",
      head_branch: "main",
      head_sha: "sha2",
      conclusion: "success",
      created_at: "2026-11-27T11:00:00Z",
      run_started_at: "2026-11-27T11:00:00Z",
      updated_at: "2026-11-27T11:05:00Z",
    },
  ];
  const jobsByRun = new Map([
    [
      1,
      [{ id: 10, name: "test", labels: ["ubuntu-latest"], conclusion: "success", started_at: "2026-11-27T10:00:00Z", completed_at: "2026-11-27T10:04:00Z" }],
    ],
    [
      2,
      [{ id: 20, name: "test", labels: ["ubuntu-latest"], conclusion: "success", started_at: "2026-11-27T11:00:00Z", completed_at: "2026-11-27T11:04:00Z" }],
    ],
  ]);

  const rel = analyzeStepsAndReliability({ runs, jobsByRun });
  assert.equal(rel.concurrencyOverlap.overlappingRunsCount, 0);
});

test("empty-repo & public-repo handling: zero runs render cleanly without NaN and custom cache cap works", async () => {
  const mockFetch = async (url) => {
    if (url.endsWith("/repos/oss/quiet")) {
      return { ok: true, status: 200, headers: new Map(), json: async () => ({ full_name: "oss/quiet", private: false, default_branch: "main" }) };
    }
    if (url.includes("/actions/runs?")) {
      return { ok: true, status: 200, headers: new Map(), json: async () => ({ workflow_runs: [] }) };
    }
    if (url.includes("/actions/cache/usage")) {
      return { ok: true, status: 200, headers: new Map(), json: async () => ({ active_caches_size_in_bytes: 5 * 1024 ** 3, active_caches_count: 2 }) };
    }
    if (url.includes("/actions/caches?")) {
      return { ok: true, status: 200, headers: new Map(), json: async () => ({ actions_caches: [] }) };
    }
    if (url.includes("/contents/.github/workflows")) {
      return { ok: false, status: 404, headers: new Map(), text: async () => "" };
    }
    return { ok: false, status: 404, headers: new Map(), text: async () => "" };
  };

  const report = await runAudit({
    repo: "oss/quiet",
    token: "ghp_test",
    cacheLimitGb: 20,
    remoteWorkflows: true,
    fetchImpl: mockFetch,
  });

  assert.equal(report.spend.isPrivate, false);
  assert.equal(report.spend.totals.runs, 0);
  // 5 GB / 20 GB = 25%
  assert.equal(report.cache.utilizationPct, 0.25);

  const term = renderTerminalReport(report, { color: false });
  assert.ok(term.includes("No workflow runs found"));
  assert.ok(term.includes("20.0 GB"));
  assert.ok(!term.includes("NaN"));

  const md = renderMarkdownReport(report);
  assert.ok(md.includes("Public (standard runners free)"));
  assert.ok(!md.includes("NaN"));

  // Check analyzeSpend effective days does not compress quiet repos when hitMaxRuns=false
  const quietSpend = analyzeSpend({
    runs: [{ id: 1, name: "CI", created_at: "2026-11-26T00:00:00Z" }, { id: 2, name: "CI", created_at: "2026-11-27T00:00:00Z" }],
    jobsByRun: new Map(),
    days: 30,
    hitMaxRuns: false,
  });
  assert.equal(quietSpend.effectiveWindowDays, 30);

  // Check analyzeCaches custom staleDays parameter
  const nowMs = Date.parse("2026-11-27T12:00:00Z");
  const c = analyzeCaches({
    available: true,
    usage: { active_caches_size_in_bytes: 1000, active_caches_count: 1 },
    caches: [
      {
        id: 1,
        ref: "refs/heads/main",
        key: "k1",
        created_at: new Date(nowMs - 4 * 86400000).toISOString(),
        last_accessed_at: new Date(nowMs - 3 * 86400000).toISOString(),
        size_in_bytes: 1000,
      },
    ],
    staleDays: 2,
    nowMs,
  });
  assert.equal(c.staleEntries.count, 1);
  assert.equal(c.pruneCandidates.length, 1);
});

test("CLI ergonomics: aliases (lint, prune), --fail-on-high, URL repo parsing, and friendly errors", () => {
  assert.equal(resolveRepo("https://github.com/facebook/react.git")?.fullName, "facebook/react");

  // `prune` alias works identically to `prune-caches`
  const pruneAlias = execFileSync(process.execPath, [BIN_PATH, "prune", "--demo", "--older-than", "3"], {
    encoding: "utf8",
  });
  assert.ok(pruneAlias.includes("acme/cloud-platform"));

  // `lint --fail-on-high` exits 2 on a temporary bad workflow file
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-actions-audit-test-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "bad.yml"),
      "name: Bad\non: [pull_request]\njobs:\n  lint:\n    runs-on: macos-latest\n    steps:\n      - uses: actions/checkout@v4\n"
    );
    let code = 0;
    try {
      execFileSync(process.execPath, [BIN_PATH, "lint", tmpDir, "--fail-on-high"], {
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch (err) {
      code = err.status;
    }
    assert.equal(code, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Help & version exit cleanly
  const helpOut = execFileSync(process.execPath, [BIN_PATH, "--help"], { encoding: "utf8" });
  assert.ok(helpOut.includes("30-SECOND QUICK START"));
  const verOut = execFileSync(process.execPath, [BIN_PATH, "--version"], { encoding: "utf8" }).trim();
  assert.equal(verOut, "1.0.0");
});
