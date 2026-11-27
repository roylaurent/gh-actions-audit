import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluatePolicyGates, runAudit, runPruneCaches } from "../src/index.mjs";
import { renderMarkdownReport } from "../src/reporters/markdown.mjs";
import { renderTerminalReport } from "../src/reporters/terminal.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const BIN_PATH = path.join(PROJECT_ROOT, "bin", "gh-actions-audit.mjs");

function makeMockFetch(routes) {
  return async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const key = `${method} ${url}`;
    for (const [pattern, handler] of routes) {
      const matched = typeof pattern === "string" ? key.includes(pattern) : pattern.test(key);
      if (matched) {
        const res = typeof handler === "function" ? handler(url, init) : handler;
        const status = res.status ?? 200;
        const body = res.body;
        return {
          ok: status >= 200 && status < 300,
          status,
          statusText: status === 200 ? "OK" : "ERR",
          headers: new Map([
            ["x-ratelimit-limit", "5000"],
            ["x-ratelimit-remaining", "4990"],
            ["x-ratelimit-reset", String(Math.floor(Date.now() / 1000) + 3600)],
          ]),
          json: async () => body,
          text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
        };
      }
    }
    return {
      ok: false,
      status: 404,
      statusText: "Not Found",
      headers: new Map(),
      json: async () => ({ message: `Unmocked: ${key}` }),
      text: async () => `Unmocked: ${key}`,
    };
  };
}

test("integration: full runAudit and runPruneCaches pipeline with mocked GitHub API", async () => {
  const deletedIds = [];
  const sampleYamlBase64 = Buffer.from(
    `name: Build\non: [pull_request]\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm run lint\n`,
    "utf8"
  ).toString("base64");

  const mockFetch = makeMockFetch([
    [
      "GET https://api.github.com/repos/octo/demo/actions/runs?",
      {
        body: {
          workflow_runs: [
            {
              id: 777,
              name: "Build",
              path: ".github/workflows/build.yml",
              event: "pull_request",
              head_branch: "feat/test",
              head_sha: "abc123",
              status: "completed",
              conclusion: "success",
              run_attempt: 1,
              created_at: "2026-11-26T10:00:00Z",
              run_started_at: "2026-11-26T10:00:00Z",
              updated_at: "2026-11-26T10:01:00Z",
            },
          ],
        },
      },
    ],
    [
      "GET https://api.github.com/repos/octo/demo/actions/runs/777/jobs",
      {
        body: {
          jobs: [
            {
              id: 888,
              name: "lint",
              workflow_name: "Build",
              status: "completed",
              conclusion: "success",
              labels: ["ubuntu-latest"],
              started_at: "2026-11-26T10:00:00Z",
              completed_at: "2026-11-26T10:00:20Z",
              steps: [
                {
                  name: "Run lint",
                  conclusion: "success",
                  started_at: "2026-11-26T10:00:05Z",
                  completed_at: "2026-11-26T10:00:20Z",
                },
              ],
            },
          ],
        },
      },
    ],
    [
      "GET https://api.github.com/repos/octo/demo/actions/jobs/888/logs",
      {
        body: "2026-11-26T10:00:10Z Cache not found for input keys: npm-lock-1234567\n",
      },
    ],
    [
      "GET https://api.github.com/repos/octo/demo/actions/cache/usage",
      {
        body: {
          active_caches_size_in_bytes: 500 * 1024 * 1024,
          active_caches_count: 1,
        },
      },
    ],
    [
      "GET https://api.github.com/repos/octo/demo/actions/caches?",
      {
        body: {
          actions_caches: [
            {
              id: 42,
              ref: "refs/heads/old-branch",
              key: "npm-lock-1234567",
              created_at: "2026-11-15T00:00:00Z",
              last_accessed_at: "2026-11-15T00:00:00Z",
              size_in_bytes: 500 * 1024 * 1024,
            },
          ],
        },
      },
    ],
    [
      /DELETE https:\/\/api\.github\.com\/repos\/octo\/demo\/actions\/caches\/(\d+)/,
      (url) => {
        deletedIds.push(Number(url.split("/").pop()));
        return { status: 204, body: "" };
      },
    ],
    [
      "GET https://api.github.com/repos/octo/demo/contents/.github/workflows/build.yml",
      {
        body: { content: sampleYamlBase64 },
      },
    ],
    [
      "GET https://api.github.com/repos/octo/demo/contents/.github/workflows",
      {
        body: [{ type: "file", name: "build.yml", path: ".github/workflows/build.yml" }],
      },
    ],
    [
      "GET https://api.github.com/repos/octo/demo",
      {
        body: { full_name: "octo/demo", private: true, default_branch: "main" },
      },
    ],
  ]);

  const report = await runAudit({
    repo: "octo/demo",
    token: "ghp_fake_token",
    deepLogs: true,
    remoteWorkflows: true,
    fetchImpl: mockFetch,
  });

  assert.equal(report.meta.repo, "octo/demo");
  assert.equal(report.spend.totals.jobs, 1);
  assert.equal(report.spend.totals.billedMinutes, 1);
  assert.equal(report.cache.available, true);
  assert.equal(report.cache.logHitRate.misses, 1);
  assert.equal(report.yaml.scannedFiles, 1);
  assert.ok(report.yaml.findings.some((f) => f.ruleId === "missing-concurrency"));

  // Renderers shouldn't throw and must include repo name
  const term = renderTerminalReport(report, { color: false });
  assert.ok(term.includes("octo/demo"));
  const md = renderMarkdownReport(report);
  assert.ok(md.includes("# GitHub Actions Cache & Spend Audit"));

  // Policy gates
  const violations = evaluatePolicyGates(report, { failOnCachePct: 4, failOnWasteUsd: 0.01 });
  assert.equal(violations.length, 2);

  // Prune dry-run vs apply
  const dry = await runPruneCaches({ repo: "octo/demo", token: "ghp_fake", apply: false, fetchImpl: mockFetch });
  assert.equal(dry.candidates.length, 1);
  assert.equal(deletedIds.length, 0);

  const applied = await runPruneCaches({ repo: "octo/demo", token: "ghp_fake", apply: true, fetchImpl: mockFetch });
  assert.equal(applied.deletedCount, 1);
  assert.deepEqual(deletedIds, [42]);
});

test("CLI: --demo, --format json/markdown, lint-yaml, prune-caches, and policy gate exit code", () => {
  const jsonRaw = execFileSync(process.execPath, [BIN_PATH, "--demo", "--format", "json"], {
    encoding: "utf8",
  });
  const parsed = JSON.parse(jsonRaw);
  assert.equal(parsed.meta.repo, "acme/cloud-platform");
  assert.equal(parsed.cache.thrashing.severity, "high");
  assert.ok(parsed.recommendations.items.length >= 4);

  const mdOut = execFileSync(process.execPath, [BIN_PATH, "--demo", "--format", "markdown"], {
    encoding: "utf8",
  });
  assert.ok(mdOut.includes("## Executive Summary"));
  assert.ok(mdOut.includes("Suggested YAML Fix"));

  const pruneOut = execFileSync(process.execPath, [BIN_PATH, "prune-caches", "--demo"], {
    encoding: "utf8",
  });
  assert.ok(pruneOut.includes("[DRY RUN]"));
  assert.ok(pruneOut.includes("gh api -X DELETE"));

  // Dogfood lint-yaml on this repo's own .github/workflows
  const lintOut = execFileSync(
    process.execPath,
    [BIN_PATH, "lint-yaml", path.join(PROJECT_ROOT, ".github", "workflows")],
    { encoding: "utf8" }
  );
  assert.ok(lintOut.includes("1 workflow file(s)"));
  // Our own ci.yml has setup-node without cache (zero npm deps!), let's verify exit 0
  assert.ok(lintOut.includes("gh-actions-audit lint-yaml"));

  // Policy gate should exit with code 2 when cache utilization exceeds threshold
  let exitCode = 0;
  try {
    execFileSync(process.execPath, [BIN_PATH, "--demo", "--no-color", "--fail-on-cache-pct", "80"], {
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (err) {
    exitCode = err.status;
  }
  assert.equal(exitCode, 2);
});
