/**
 * Realistic deterministic demo dataset for `gh-actions-audit --demo`.
 * Lets anyone preview the full spend, billing-rounding, cache-thrashing,
 * flakiness, and YAML optimization report with zero credentials.
 */

export function buildDemoDataset() {
  const nowMs = Date.parse("2026-11-27T12:00:00Z");
  const iso = (offsetMinutes) => new Date(nowMs + offsetMinutes * 60000).toISOString();

  const repoInfo = {
    full_name: "acme/cloud-platform",
    private: true,
    default_branch: "main",
  };

  const runs = [];
  const jobsByRun = new Map();
  let runId = 10000;
  let jobId = 50000;

  const makeJob = ({
    name,
    workflowName,
    labels,
    startOffsetMin,
    durationSec,
    queueSec = 9,
    conclusion = "success",
    steps = [],
  }) => {
    const id = jobId++;
    const queuedMs = nowMs + startOffsetMin * 60000 - queueSec * 1000;
    const startMs = nowMs + startOffsetMin * 60000;
    const endMs = startMs + durationSec * 1000;
    let cursorMs = startMs;

    const builtSteps = steps.map((s, idx) => {
      const sStart = cursorMs;
      const sEnd = Math.min(endMs, sStart + s.sec * 1000);
      cursorMs = sEnd;
      return {
        name: s.name,
        number: idx + 1,
        status: "completed",
        conclusion: s.conclusion || (conclusion === "failure" && idx === steps.length - 1 ? "failure" : "success"),
        started_at: new Date(sStart).toISOString(),
        completed_at: new Date(sEnd).toISOString(),
      };
    });

    return {
      id,
      name,
      workflow_name: workflowName,
      status: "completed",
      conclusion,
      labels,
      runner_name: "GitHub Actions",
      created_at: new Date(queuedMs).toISOString(),
      started_at: new Date(startMs).toISOString(),
      completed_at: new Date(endMs).toISOString(),
      steps: builtSteps,
    };
  };

  // Generate 14 days of realistic CI activity (36 runs across 4 workflows)
  for (let day = 13; day >= 0; day--) {
    const baseMin = -day * 1440;

    // 1. Main CI workflow (runs twice a day; includes overlapping PR pushes every 3rd day)
    for (let k = 0; k < 2; k++) {
      const id = runId++;
      const startOff = baseMin - 600 + k * (day % 3 === 0 ? 2 : 180); // overlap when k=1 & day%3===0
      const branch = day % 3 === 0 ? `feat/billing-v${day}` : "main";
      const isFlaky = day % 4 === 0 && k === 0;
      const isFailed = day % 5 === 0 && k === 1;

      runs.push({
        id,
        name: "CI",
        path: ".github/workflows/ci.yml",
        event: branch === "main" ? "push" : "pull_request",
        head_branch: branch,
        head_sha: `sha_${day}_${k}_abcdef1234`,
        status: "completed",
        conclusion: isFailed ? "failure" : "success",
        run_attempt: isFlaky ? 2 : 1,
        created_at: iso(startOff),
        run_started_at: iso(startOff),
        updated_at: iso(startOff + 8),
      });

      const runJobs = [
        // Tiny fragmented jobs -> huge billing rounding penalty!
        makeJob({
          name: "lint",
          workflowName: "CI",
          labels: ["ubuntu-latest"],
          startOffsetMin: startOff,
          durationSec: 18 + (day % 7), // 18-24s -> billed 1m (~65% rounding waste)
          steps: [
            { name: "Checkout", sec: 4 },
            { name: "Setup Node", sec: 6 },
            { name: "Run ESLint", sec: 11 },
          ],
        }),
        makeJob({
          name: "format-check",
          workflowName: "CI",
          labels: ["ubuntu-latest"],
          startOffsetMin: startOff,
          durationSec: 14 + (day % 5), // 14-18s -> billed 1m (~73% rounding waste)
          steps: [
            { name: "Checkout", sec: 4 },
            { name: "Run Prettier", sec: 11 },
          ],
        }),
        makeJob({
          name: "typecheck",
          workflowName: "CI",
          labels: ["ubuntu-latest"],
          startOffsetMin: startOff,
          durationSec: 64 + (day % 8), // 64-71s -> just over 1m, billed 2m (~44% rounding waste!)
          steps: [
            { name: "Checkout", sec: 5 },
            { name: "npm ci", sec: 38 },
            { name: "tsc --noEmit", sec: 24 },
          ],
        }),
        makeJob({
          name: "unit-tests",
          workflowName: "CI",
          labels: ["ubuntu-latest"],
          startOffsetMin: startOff,
          durationSec: 185 + (day % 20),
          conclusion: isFailed ? "failure" : "success",
          steps: [
            { name: "Checkout", sec: 8 },
            { name: "npm ci", sec: 82 },
            { name: "Run Vitest", sec: 98 },
          ],
        }),
      ];

      // Add a failed first attempt + passed retry inside the run for flaky days
      if (isFlaky) {
        runJobs.push(
          makeJob({
            name: "e2e-playwright",
            workflowName: "CI",
            labels: ["ubuntu-latest"],
            startOffsetMin: startOff + 1,
            durationSec: 215,
            conclusion: "failure",
            steps: [
              { name: "Checkout", sec: 6 },
              { name: "Install Playwright", sec: 65 },
              { name: "Run E2E suite", sec: 144, conclusion: "failure" },
            ],
          }),
          makeJob({
            name: "e2e-playwright",
            workflowName: "CI",
            labels: ["ubuntu-latest"],
            startOffsetMin: startOff + 5,
            durationSec: 230,
            conclusion: "success",
            steps: [
              { name: "Checkout", sec: 6 },
              { name: "Install Playwright", sec: 62 },
              { name: "Run E2E suite", sec: 162 },
            ],
          })
        );
      }

      jobsByRun.set(id, runJobs);
    }

    // 2. macOS Desktop & SDK Build (runs once every 2 days; plus a spike burst on day 3)
    const macRunsToday = day === 3 ? 3 : day % 2 === 0 ? 1 : 0;
    for (let m = 0; m < macRunsToday; m++) {
      const id = runId++;
      const startOff = baseMin - 240 + m * 35;
      runs.push({
        id,
        name: "Desktop Build & Verify",
        path: ".github/workflows/desktop.yml",
        event: "pull_request",
        head_branch: `feat/ui-polish-${day}`,
        head_sha: `sha_mac_${day}_${m}_9999`,
        status: "completed",
        conclusion: "success",
        run_attempt: 1,
        created_at: iso(startOff),
        run_started_at: iso(startOff),
        updated_at: iso(startOff + 14),
      });

      jobsByRun.set(id, [
        makeJob({
          name: "macos-build-and-test",
          workflowName: "Desktop Build & Verify",
          labels: ["macos-latest"],
          startOffsetMin: startOff,
          queueSec: 42 + (day % 28), // higher macOS runner queue wait
          durationSec: 612 + (day % 30), // ~10.3m -> billed 11m @ $0.062/min = $0.68/job
          steps: [
            { name: "Checkout (full history)", sec: 28 },
            { name: "Cargo build --release", sec: 430 },
            { name: "Run SDK tests", sec: 160 },
          ],
        }),
        makeJob({
          name: "macos-docs-lint",
          workflowName: "Desktop Build & Verify",
          labels: ["macos-latest"], // Anti-pattern: running docs lint on macOS!
          startOffsetMin: startOff,
          queueSec: 36 + (day % 18),
          durationSec: 66, // 1m06s -> billed 2m @ $0.062/min = $0.124 per lint!
          steps: [
            { name: "Checkout", sec: 8 },
            { name: "Markdown lint", sec: 58 },
          ],
        }),
      ]);
    }
  }

  // Build realistic cache entries nearing 10 GB cap (8.92 GB -> 89.2% utilization, eviction thrashing!)
  const caches = [];
  let cacheId = 9001;
  const MB = 1024 * 1024;

  // 1) Volatile webpack/next build cache keyed by github.sha (write-only, 14 entries x 390 MB = ~5.46 GB!)
  for (let i = 0; i < 14; i++) {
    const createdOff = -(i * 210 + 45);
    caches.push({
      id: cacheId++,
      ref: i % 3 === 0 ? "refs/heads/main" : `refs/pull/${410 + i}/merge`,
      key: `Linux-webpack-build-${(0xa1b2c3d + i * 7919).toString(16)}deadbeef`,
      version: "v1",
      created_at: iso(createdOff),
      last_accessed_at: iso(createdOff), // NEVER REUSED!
      size_in_bytes: Math.round((375 + (i % 4) * 15) * MB),
    });
  }

  // 2) Cargo target cache (heavily reused on main, but large)
  for (let i = 0; i < 4; i++) {
    const createdOff = -(i * 720 + 180);
    caches.push({
      id: cacheId++,
      ref: i === 0 ? "refs/heads/main" : `refs/pull/${390 + i}/merge`,
      key: `macOS-cargo-target-${(0x98f012a + i * 313).toString(16)}`,
      version: "v1",
      created_at: iso(createdOff),
      last_accessed_at: iso(i === 0 ? -25 : createdOff + (i === 1 ? 300 : 0)),
      size_in_bytes: Math.round((610 + i * 25) * MB),
    });
  }

  // 3) Stale npm / playwright caches from old feature branches (>5 days untouched)
  for (let i = 0; i < 6; i++) {
    const createdOff = -((6 + i) * 1440);
    caches.push({
      id: cacheId++,
      ref: `refs/heads/feat/legacy-migration-${i + 1}`,
      key: `Linux-playwright-browsers-${(0x44cc00 + i * 17).toString(16)}`,
      version: "v1",
      created_at: iso(createdOff),
      last_accessed_at: iso(createdOff + 60),
      size_in_bytes: Math.round((185 + i * 12) * MB),
    });
  }

  const totalCacheBytes = caches.reduce((sum, c) => sum + c.size_in_bytes, 0);

  const cacheData = {
    available: true,
    usage: {
      active_caches_size_in_bytes: totalCacheBytes,
      active_caches_count: caches.length,
    },
    caches,
  };

  // Sample job logs simulating `--deep-logs` empirical cache hit/miss analysis
  // Mirrors real GitHub Actions ordering: Restore runs early, Post-save runs at end of job.
  const jobLogs = [
    {
      jobId: 50001,
      jobName: "unit-tests",
      workflowName: "CI",
      text: [
        "2026-11-27T02:00:10Z Cache not found for input keys: Linux-webpack-build-a1b2c3ddeadbeef",
        "2026-11-27T02:00:12Z Cache restored from key: setup-node-Linux-npm-7f8a9b1c2d3e",
        "2026-11-27T02:01:40Z Cache saved with key: Linux-webpack-build-a1b2c3ddeadbeef",
        "2026-11-27T02:01:41Z Cache hit occurred on the primary key setup-node-Linux-npm-7f8a9b1c2d3e, not saving cache.",
      ].join("\n"),
    },
    {
      jobId: 50002,
      jobName: "unit-tests",
      workflowName: "CI",
      text: [
        "2026-11-26T18:00:10Z Cache not found for input keys: Linux-webpack-build-a1b4b2cdeadbeef",
        "2026-11-26T18:01:38Z Cache saved with key: Linux-webpack-build-a1b4b2cdeadbeef",
        "2026-11-26T18:00:14Z Cache restored from key: macOS-cargo-target-98f012a",
      ].join("\n"),
    },
    {
      jobId: 50003,
      jobName: "unit-tests",
      workflowName: "CI",
      text: [
        "2026-11-26T10:00:10Z Cache not found for input keys: Linux-webpack-build-a1b6a1bdeadbeef",
        "2026-11-26T10:00:11Z Cache not found for input keys: Linux-playwright-browsers-44cc00",
        "2026-11-26T10:02:10Z Cache saved with key: Linux-webpack-build-a1b6a1bdeadbeef",
      ].join("\n"),
    },
  ];

  // Sample active artifacts (Playwright videos/traces kept for default 90 days -> storage bloat)
  const artifacts = [];
  for (let i = 0; i < 12; i++) {
    const createdOff = -(i * 1440 + 120);
    artifacts.push({
      id: 7000 + i,
      name: i % 3 === 0 ? "macos-dmg-bundle" : "playwright-traces",
      size_in_bytes: Math.round((i % 3 === 0 ? 290 : 165) * MB),
      expired: false,
      created_at: iso(createdOff),
      expires_at: iso(createdOff + 90 * 1440), // default 90-day retention!
    });
  }
  const artifactsData = { available: true, artifacts };

  // Sample workflow YAML files illustrating real anti-patterns
  const workflowFiles = [
    {
      filename: "ci.yml",
      path: ".github/workflows/ci.yml",
      content: `name: CI
on:
  push:
    branches: [main]
  pull_request:

jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm run lint

  format-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npx prettier --check .

  unit-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/cache@v4
        with:
          path: .next/cache
          key: Linux-webpack-build-\${{ github.sha }}
      - run: npm ci && npm test
      - uses: actions/upload-artifact@v4
        with:
          name: playwright-traces
          path: test-results/
`,
    },
    {
      filename: "desktop.yml",
      path: ".github/workflows/desktop.yml",
      content: `name: Desktop Build & Verify
on:
  pull_request:

jobs:
  macos-build-and-test:
    runs-on: macos-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: cargo test --release

  macos-docs-lint:
    runs-on: macos-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - run: npx markdownlint-cli2 "**/*.md"
`,
    },
  ];

  return {
    nowMs,
    repoInfo,
    runs,
    jobsByRun,
    cacheData,
    artifactsData,
    jobLogs,
    workflowFiles,
  };
}
