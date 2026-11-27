import assert from "node:assert/strict";
import test from "node:test";
import { analyzeCacheLogs, analyzeCaches } from "../src/analyzers/cache.mjs";
import { buildRecommendations } from "../src/analyzers/recommendations.mjs";
import { analyzeSpend } from "../src/analyzers/spend.mjs";
import { analyzeStepsAndReliability } from "../src/analyzers/steps.mjs";
import { analyzeWorkflowFiles } from "../src/analyzers/yaml.mjs";
import { classifyRunner, computeBilledMinutes, DEFAULT_RATES_2026, getRatePerMinute, LEGACY_RATES } from "../src/pricing.mjs";
import { formatBytes, formatDuration, normalizeCacheKeyPrefix, parseGitRemote } from "../src/utils.mjs";

test("pricing: classifies GitHub-hosted and self-hosted runners accurately", () => {
  assert.equal(classifyRunner(["ubuntu-latest"]).tier, "linux");
  assert.equal(classifyRunner(["ubuntu-slim"]).tier, "linux_slim");
  assert.equal(classifyRunner(["ubuntu-24.04-arm"]).tier, "linux_arm");
  assert.equal(classifyRunner(["ubuntu-latest-8-cores"]).tier, "linux_8core");
  assert.equal(classifyRunner(["windows-2022"]).tier, "windows");
  assert.equal(classifyRunner(["macos-14"]).tier, "macos");
  assert.equal(classifyRunner(["macos-14-xlarge"]).tier, "macos_xlarge");

  const sh = classifyRunner(["self-hosted", "linux", "x64"]);
  assert.equal(sh.tier, "self_hosted");
  assert.equal(sh.hosted, false);
  assert.equal(getRatePerMinute(sh.tier, DEFAULT_RATES_2026), 0);

  assert.equal(getRatePerMinute("linux", DEFAULT_RATES_2026), 0.006);
  assert.equal(getRatePerMinute("linux", LEGACY_RATES), 0.008);
  assert.equal(getRatePerMinute("macos", DEFAULT_RATES_2026), 0.062);
});

test("pricing: computes per-job ceiling billed minutes", () => {
  assert.equal(computeBilledMinutes(0), 0);
  assert.equal(computeBilledMinutes(1), 1);
  assert.equal(computeBilledMinutes(15), 1);
  assert.equal(computeBilledMinutes(60), 1);
  assert.equal(computeBilledMinutes(61), 2);
  assert.equal(computeBilledMinutes(125), 3);
});

test("utils: normalizes cache key prefixes and parses git remotes", () => {
  assert.equal(
    normalizeCacheKeyPrefix("Linux-node-modules-e3b0c44298fc1c149afbf4c8996fb924"),
    "Linux-node-modules-*"
  );
  assert.equal(normalizeCacheKeyPrefix("cargo-target-2026-11-27-abcdef12"), "cargo-target-*");
  assert.equal(parseGitRemote("git@github.com:octocat/hello-world.git")?.fullName, "octocat/hello-world");
  assert.equal(parseGitRemote("https://github.com/vercel/next.js.git")?.fullName, "vercel/next.js");
  assert.equal(parseGitRemote("https://ghe.acme.internal/platform/api")?.host, "ghe.acme.internal");
  assert.equal(formatBytes(1024 * 1024 * 512), "512 MB");
  assert.equal(formatDuration(125), "2m 05s");
});

test("spend analyzer: accurately measures per-job billing rounding waste and runner costs", () => {
  const runs = [
    {
      id: 1,
      name: "CI",
      path: ".github/workflows/ci.yml",
      event: "pull_request",
      created_at: "2026-11-20T10:00:00Z",
    },
    {
      id: 2,
      name: "CI",
      path: ".github/workflows/ci.yml",
      event: "push",
      created_at: "2026-11-27T10:00:00Z",
    },
  ];
  const jobsByRun = new Map([
    [
      1,
      [
        {
          id: 10,
          name: "lint",
          labels: ["ubuntu-latest"],
          conclusion: "success",
          started_at: "2026-11-20T10:00:00Z",
          completed_at: "2026-11-20T10:00:15Z", // 15s -> 1m billed (45s rounding waste)
        },
        {
          id: 11,
          name: "typecheck",
          labels: ["ubuntu-latest"],
          conclusion: "failure",
          started_at: "2026-11-20T10:00:00Z",
          completed_at: "2026-11-20T10:01:05Z", // 65s -> 2m billed (55s rounding waste)
        },
      ],
    ],
    [
      2,
      [
        {
          id: 20,
          name: "lint",
          labels: ["ubuntu-latest"],
          conclusion: "success",
          started_at: "2026-11-27T10:00:00Z",
          completed_at: "2026-11-27T10:00:15Z", // 15s -> 1m billed
        },
        {
          id: 21,
          name: "ios-build",
          labels: ["macos-latest"],
          conclusion: "success",
          started_at: "2026-11-27T10:00:00Z",
          completed_at: "2026-11-27T10:02:00Z", // 120s -> 2m billed @ $0.062 = $0.124
        },
      ],
    ],
  ]);

  const result = analyzeSpend({ runs, jobsByRun, days: 14, isPrivate: true });
  assert.equal(result.totals.jobs, 4);
  assert.equal(result.totals.billedMinutes, 6); // 1 + 2 + 1 + 2
  // Actual minutes = (15 + 65 + 15 + 120)/60 = 215/60 = 3.5833m -> rounding waste = 2.4167m
  assert.ok(Math.abs(result.totals.roundingWasteMinutes - 2.42) < 0.02);
  // Total cost: 4 * 0.006 + 2 * 0.062 = 0.024 + 0.124 = 0.148
  assert.ok(Math.abs(result.totals.totalCostUsd - 0.148) < 0.0005);
  assert.equal(result.totals.failedBilledMinutes, 2);
  assert.equal(result.roundingOffenders.length, 1);
  assert.equal(result.roundingOffenders[0].jobName, "lint");
});

test("cache analyzer: detects 10GB eviction thrashing, write-only caches, and empirical log hit rates", () => {
  const nowMs = Date.parse("2026-11-27T12:00:00Z");
  const GB = 1024 * 1024 * 1024;
  const caches = [];
  for (let i = 0; i < 10; i++) {
    const created = new Date(nowMs - (i + 1) * 3 * 3600 * 1000).toISOString();
    caches.push({
      id: i + 1,
      ref: `refs/pull/${100 + i}/merge`,
      key: `Linux-webpack-abcdef${i}0000`,
      created_at: created,
      last_accessed_at: created, // never reused
      size_in_bytes: Math.round(0.9 * GB),
    });
  }

  const jobLogs = [
    {
      jobId: 1,
      jobName: "build",
      text: [
        "2026-11-27T10:00:00Z Cache hit occurred on the primary key Linux-npm-abc1234, not saving cache.",
        "2026-11-27T10:00:01Z Cache restored from key: Linux-npm-abc1234",
        "2026-11-27T10:00:02Z Cache restored from key: Linux-cargo-def5678",
        "2026-11-27T10:00:03Z Cache not found for input keys: Linux-webpack-abcdef00000",
        "2026-11-27T10:01:00Z Cache saved with key: Linux-webpack-abcdef00000",
      ].join("\n"),
    },
  ];

  const cacheResult = analyzeCaches({
    available: true,
    usage: { active_caches_size_in_bytes: Math.round(9.0 * GB), active_caches_count: 10 },
    caches,
    defaultBranch: "main",
    jobLogs,
    nowMs,
  });

  assert.equal(cacheResult.thrashing.detected, true);
  assert.equal(cacheResult.thrashing.severity, "high");
  assert.equal(cacheResult.neverReused.count, 10);
  assert.equal(cacheResult.prefixes.length, 1);
  assert.equal(cacheResult.prefixes[0].prefix, "Linux-webpack-*");

  // Log hit rate should NOT double-count the restored line right after primary hit
  assert.equal(cacheResult.logHitRate.exactHits, 1);
  assert.equal(cacheResult.logHitRate.prefixRestores, 1);
  assert.equal(cacheResult.logHitRate.misses, 1);
  assert.equal(cacheResult.logHitRate.totalLookups, 3);
  assert.ok(Math.abs(cacheResult.logHitRate.hitRate - 2 / 3) < 0.001);

  const emptyLogs = analyzeCacheLogs([]);
  assert.equal(emptyLogs.sampledJobs, 0);
  assert.equal(emptyLogs.hitRate, null);
});

test("steps & reliability analyzer: catches flaky retries and overlapping runs", () => {
  const runs = [
    {
      id: 100,
      name: "CI",
      event: "pull_request",
      head_branch: "feat/x",
      head_sha: "sha1",
      conclusion: "success",
      run_attempt: 2,
      created_at: "2026-11-27T10:00:00Z",
      run_started_at: "2026-11-27T10:00:00Z",
      updated_at: "2026-11-27T10:10:00Z",
    },
    {
      id: 101,
      name: "CI",
      event: "pull_request",
      head_branch: "feat/x",
      head_sha: "sha2",
      conclusion: "success",
      run_attempt: 1,
      created_at: "2026-11-27T10:03:00Z", // overlaps run 100 while run 100 was not cancelled!
      run_started_at: "2026-11-27T10:03:00Z",
      updated_at: "2026-11-27T10:12:00Z",
    },
  ];
  const jobsByRun = new Map([
    [
      100,
      [
        {
          id: 1,
          name: "e2e",
          labels: ["ubuntu-latest"],
          conclusion: "failure",
          started_at: "2026-11-27T10:00:00Z",
          completed_at: "2026-11-27T10:03:00Z",
          steps: [
            { name: "Run tests", conclusion: "failure", started_at: "2026-11-27T10:00:30Z", completed_at: "2026-11-27T10:03:00Z" },
          ],
        },
        {
          id: 2,
          name: "e2e",
          labels: ["ubuntu-latest"],
          conclusion: "success",
          started_at: "2026-11-27T10:04:00Z",
          completed_at: "2026-11-27T10:07:00Z",
          steps: [
            { name: "Run tests", conclusion: "success", started_at: "2026-11-27T10:04:30Z", completed_at: "2026-11-27T10:07:00Z" },
          ],
        },
      ],
    ],
    [
      101,
      [
        {
          id: 3,
          name: "e2e",
          labels: ["ubuntu-latest"],
          conclusion: "success",
          started_at: "2026-11-27T10:03:00Z",
          completed_at: "2026-11-27T10:06:00Z",
          steps: [
            { name: "Run tests", conclusion: "success", started_at: "2026-11-27T10:03:30Z", completed_at: "2026-11-27T10:06:00Z" },
          ],
        },
      ],
    ],
  ]);

  const rel = analyzeStepsAndReliability({ runs, jobsByRun, monthlyFactor: 2 });
  assert.equal(rel.flakiness.flakyRunsCount, 1);
  assert.equal(rel.flakiness.wastedMinutes, 3);
  assert.equal(rel.concurrencyOverlap.overlappingRunsCount, 1);
  assert.equal(rel.slowestSteps[0].stepName, "Run tests");
  assert.equal(rel.slowestSteps[0].executions, 3);
});

test("yaml analyzer: detects anti-patterns and produces zero findings on a clean workflow", () => {
  const badYaml = `name: Bad CI
on:
  pull_request:
  push:
    branches: [main]

jobs:
  lint:
    runs-on: macos-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: actions/cache@v4
        with:
          path: ~/.cache
          key: cache-\${{ github.sha }}
      - run: npm run lint
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test
`;

  const badRes = analyzeWorkflowFiles([{ filename: "bad.yml", path: "bad.yml", content: badYaml }]);
  const ruleIds = new Set(badRes.findings.map((f) => f.ruleId));
  assert.ok(ruleIds.has("missing-concurrency"));
  assert.ok(ruleIds.has("missing-paths-ignore"));
  assert.ok(ruleIds.has("missing-timeout"));
  assert.ok(ruleIds.has("volatile-cache-key"));
  assert.ok(ruleIds.has("setup-without-cache"));
  assert.ok(ruleIds.has("full-git-clone"));
  assert.ok(ruleIds.has("overprovisioned-os-runner"));

  const cleanYaml = `name: Clean CI
on:
  pull_request:
    paths-ignore:
      - "**.md"

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  test:
    runs-on: ubuntu-slim
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm test
`;

  const cleanRes = analyzeWorkflowFiles([{ filename: "clean.yml", path: "clean.yml", content: cleanYaml }]);
  assert.equal(cleanRes.findings.length, 0);

  // Also test recommendation engine capping
  const spend = analyzeSpend({ runs: [], jobsByRun: new Map() });
  const cache = analyzeCaches({ available: false, usage: null, caches: [] });
  const reliability = analyzeStepsAndReliability({ runs: [], jobsByRun: new Map() });
  const recs = buildRecommendations({ spend, cache, reliability, yaml: badRes });
  assert.ok(recs.items.length >= 3);
});
