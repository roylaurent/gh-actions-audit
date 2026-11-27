/**
 * Zero-dependency GitHub Actions workflow YAML inspector & static optimizer.
 * Properly handles block scalars (`run: |`, `restore-keys: |`), inline arrays,
 * multi-line `runs-on` lists, and ecosystem-aware caching defaults.
 */

import fs from "node:fs";
import path from "node:path";

/**
 * Reads local workflow YAML files from a directory.
 * @param {string} workflowsDir
 * @returns {Array<{ filename: string, path: string, content: string }>}
 */
export function loadLocalWorkflows(workflowsDir) {
  if (!workflowsDir || !fs.existsSync(workflowsDir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(workflowsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  return entries
    .filter((e) => e.isFile() && /\.ya?ml$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => {
      const fullPath = path.join(workflowsDir, e.name);
      return {
        filename: e.name,
        path: fullPath,
        content: fs.readFileSync(fullPath, "utf8"),
      };
    });
}

function isBlockScalarIndicator(val) {
  return /^[|>][+-]?\d*$/.test(String(val || "").trim());
}

/**
 * Lightweight indentation-aware parser specialized for GitHub Actions workflow YAML.
 * Extracts workflow name, triggers, top-level concurrency, and per-job metadata/steps.
 *
 * @param {string} content
 * @param {string} filename
 */
export function parseWorkflowYaml(content, filename = "workflow.yml") {
  const rawLines = String(content || "").split(/\r?\n/);

  const workflow = {
    filename,
    name: filename,
    triggers: [],
    pushHasBranchFilter: false,
    onLine: 1,
    onEndLine: 1,
    hasPathsFilter: false,
    hasConcurrency: false,
    cancelInProgress: false,
    jobs: [],
  };

  let topSection = null;
  let currentOnTrigger = null;
  let jobsIndent = null;
  let currentJob = null;
  let jobPropIndent = null;
  let inJobRunsOnList = false;
  let inSteps = false;
  let stepsIndent = null;
  let currentStep = null;
  let inStepWith = false;
  let stepWithIndent = null;
  let inConcurrency = false;

  // Block scalar tracking so lines inside `run: |` or `restore-keys: |` are captured verbatim
  // and never misparsed as YAML keys.
  let blockScalar = null; // { minIndent: number, target: 'run' | 'with', key?: string }

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const lineNum = i + 1;

    if (/^\s*$/.test(raw)) continue;
    const indent = raw.match(/^(\s*)/)[1].length;

    // Handle active block scalar (`|` or `>`)
    if (blockScalar) {
      if (indent > blockScalar.minIndent) {
        if (currentStep) {
          const textLine = raw.slice(Math.min(indent, blockScalar.minIndent + 2));
          if (blockScalar.target === "run") {
            currentStep.run = currentStep.run ? `${currentStep.run}\n${textLine}` : textLine;
          } else if (blockScalar.target === "with" && blockScalar.key) {
            const prev = currentStep.with[blockScalar.key] || "";
            currentStep.with[blockScalar.key] = prev ? `${prev}\n${textLine}` : textLine;
          }
        }
        continue;
      }
      blockScalar = null;
    }

    if (/^\s*#/.test(raw)) continue;
    const trimmed = stripInlineComment(raw.trim());
    if (!trimmed) continue;

    // Top-level keys (indent === 0)
    if (indent === 0) {
      inSteps = false;
      inStepWith = false;
      inJobRunsOnList = false;
      currentJob = null;
      currentStep = null;
      inConcurrency = false;

      const nameMatch = trimmed.match(/^name:\s*(.+)$/);
      if (nameMatch) {
        workflow.name = unquote(nameMatch[1]);
        topSection = "name";
        continue;
      }

      if (/^["']?on["']?:/.test(trimmed)) {
        topSection = "on";
        currentOnTrigger = null;
        workflow.onLine = lineNum;
        workflow.onEndLine = lineNum;
        const rest = trimmed.replace(/^["']?on["']?:\s*/, "").trim();
        if (rest) {
          if (rest.startsWith("[")) {
            rest
              .slice(1, rest.endsWith("]") ? -1 : undefined)
              .split(",")
              .map((s) => unquote(s.trim()))
              .filter(Boolean)
              .forEach((t) => workflow.triggers.push(t));
          } else {
            workflow.triggers.push(unquote(rest));
          }
        }
        continue;
      }

      if (/^concurrency:/.test(trimmed)) {
        topSection = "concurrency";
        workflow.hasConcurrency = true;
        inConcurrency = true;
        if (/cancel-in-progress:\s*true/i.test(trimmed)) {
          workflow.cancelInProgress = true;
        }
        continue;
      }

      if (/^jobs:/.test(trimmed)) {
        topSection = "jobs";
        jobsIndent = null;
        continue;
      }

      topSection = trimmed.split(":")[0].trim();
      continue;
    }

    // Inside `on:` block
    if (topSection === "on") {
      workflow.onEndLine = lineNum;
      if (indent <= 4) {
        const listMatch = trimmed.match(/^-\s+([a-zA-Z0-9_-]+)/);
        const keyMatch = trimmed.match(/^([a-zA-Z0-9_-]+):/);
        if (listMatch) {
          workflow.triggers.push(listMatch[1]);
          currentOnTrigger = listMatch[1];
        } else if (keyMatch && indent === 2) {
          workflow.triggers.push(keyMatch[1]);
          currentOnTrigger = keyMatch[1];
        }
      }
      if (currentOnTrigger === "push" && /^(branches|branches-ignore|tags|tags-ignore):/.test(trimmed)) {
        workflow.pushHasBranchFilter = true;
      }
      if (/^(paths|paths-ignore):/.test(trimmed)) {
        workflow.hasPathsFilter = true;
      }
      continue;
    }

    // Inside top-level `concurrency:`
    if (topSection === "concurrency" && inConcurrency) {
      if (/^cancel-in-progress:\s*true/i.test(trimmed)) {
        workflow.cancelInProgress = true;
      }
      continue;
    }

    // Inside `jobs:`
    if (topSection === "jobs") {
      if (jobsIndent === null) {
        jobsIndent = indent;
      }

      // New job key
      if (indent === jobsIndent && /^[a-zA-Z0-9_.-]+:\s*$/.test(trimmed)) {
        const jobId = trimmed.replace(/:$/, "").trim();
        currentJob = {
          id: jobId,
          name: jobId,
          line: lineNum,
          runsOn: "",
          timeoutMinutes: null,
          hasConcurrency: false,
          cancelInProgress: false,
          usesReusableWorkflow: false,
          steps: [],
        };
        workflow.jobs.push(currentJob);
        jobPropIndent = null;
        inJobRunsOnList = false;
        inSteps = false;
        inStepWith = false;
        currentStep = null;
        continue;
      }

      if (!currentJob) continue;
      if (jobPropIndent === null && indent > jobsIndent) {
        jobPropIndent = indent;
      }

      // Direct properties of a job
      if (indent === jobPropIndent) {
        inSteps = false;
        inStepWith = false;
        inJobRunsOnList = false;
        currentStep = null;

        const mName = trimmed.match(/^name:\s*(.+)$/);
        if (mName) {
          currentJob.name = unquote(mName[1]);
          continue;
        }

        const mRunsOn = trimmed.match(/^runs-on:\s*(.*)$/);
        if (mRunsOn) {
          const val = unquote(mRunsOn[1]);
          if (val) {
            currentJob.runsOn = val;
          } else {
            inJobRunsOnList = true;
          }
          continue;
        }

        const mTimeout = trimmed.match(/^timeout-minutes:\s*(\d+)/);
        if (mTimeout) {
          currentJob.timeoutMinutes = Number(mTimeout[1]);
          continue;
        }

        if (/^concurrency:/.test(trimmed)) {
          currentJob.hasConcurrency = true;
          if (/cancel-in-progress:\s*true/i.test(trimmed)) {
            currentJob.cancelInProgress = true;
          }
          continue;
        }

        if (/^uses:\s*/.test(trimmed)) {
          currentJob.usesReusableWorkflow = true;
          continue;
        }

        if (/^steps:/.test(trimmed)) {
          inSteps = true;
          stepsIndent = null;
          continue;
        }
        continue;
      }

      // Multi-line `runs-on:` array items
      if (inJobRunsOnList && indent > jobPropIndent && trimmed.startsWith("-")) {
        const item = unquote(trimmed.slice(1).trim());
        currentJob.runsOn = currentJob.runsOn ? `${currentJob.runsOn}, ${item}` : item;
        continue;
      }

      // Nested under job concurrency
      if (!inSteps && currentJob.hasConcurrency && /^cancel-in-progress:\s*true/i.test(trimmed)) {
        currentJob.cancelInProgress = true;
        continue;
      }

      // Inside `steps:`
      if (inSteps) {
        if (stepsIndent === null) {
          stepsIndent = indent;
        }

        if (indent === stepsIndent && trimmed.startsWith("-")) {
          inStepWith = false;
          stepWithIndent = null;
          currentStep = {
            line: lineNum,
            name: "",
            uses: "",
            run: "",
            with: {},
          };
          currentJob.steps.push(currentStep);

          const afterDash = trimmed.slice(1).trim();
          if (afterDash) {
            const startedBlock = applyStepField(currentStep, afterDash, indent);
            if (startedBlock) blockScalar = startedBlock;
          }
          continue;
        }

        if (!currentStep) continue;

        if (inStepWith && stepWithIndent !== null && indent >= stepWithIndent) {
          const kv = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
          if (kv) {
            const propKey = kv[1];
            const propVal = kv[2].trim();
            if (isBlockScalarIndicator(propVal)) {
              currentStep.with[propKey] = "";
              blockScalar = { minIndent: indent, target: "with", key: propKey };
            } else {
              currentStep.with[propKey] = unquote(propVal);
            }
          }
          continue;
        }

        inStepWith = false;
        if (/^with:\s*$/.test(trimmed)) {
          inStepWith = true;
          stepWithIndent = indent + 1;
          continue;
        }

        const startedBlock = applyStepField(currentStep, trimmed, indent);
        if (startedBlock) blockScalar = startedBlock;
      }
    }
  }

  return workflow;
}

function applyStepField(step, text, indent) {
  const mName = text.match(/^name:\s*(.+)$/);
  if (mName) {
    step.name = unquote(mName[1]);
    return null;
  }
  const mUses = text.match(/^uses:\s*(.+)$/);
  if (mUses) {
    step.uses = unquote(mUses[1]);
    return null;
  }
  const mRun = text.match(/^run:\s*(.*)$/);
  if (mRun) {
    const val = mRun[1].trim();
    if (isBlockScalarIndicator(val)) {
      return { minIndent: indent, target: "run" };
    }
    step.run = unquote(val);
    return null;
  }
  return null;
}

function stripInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function unquote(val) {
  const s = String(val || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

const SETUP_ACTIONS_WITH_CACHE = [
  {
    pattern: /^actions\/setup-node@/i,
    label: "setup-node",
    suggestion: "cache: 'npm' # or 'pnpm' / 'yarn'",
    pkgManagerUsage: /\b(npm|npx|yarn|pnpm)\b/i,
    explicitCacheMatch: /\b(npm|yarn|pnpm|node_modules)\b/i,
    cacheEnabledByDefault: () => false,
  },
  {
    pattern: /^actions\/setup-python@/i,
    label: "setup-python",
    suggestion: "cache: 'pip' # or 'poetry' / 'pipenv'",
    pkgManagerUsage: /\b(pip|pip3|poetry|pipenv|uv)\b/i,
    explicitCacheMatch: /\b(pip|poetry|venv|virtualenv)\b/i,
    cacheEnabledByDefault: () => false,
  },
  {
    // Note: actions/setup-go@v4+ enables caching by default unless cache: false is set!
    pattern: /^actions\/setup-go@/i,
    label: "setup-go",
    suggestion: "cache: true",
    pkgManagerUsage: /\bgo\s+(build|test|mod|run|vet)\b/i,
    explicitCacheMatch: /\b(go-build|pkg\/mod|gopath|gocache)\b/i,
    cacheEnabledByDefault: (uses) => /@v([4-9]|\d{2,})/i.test(uses),
  },
  {
    pattern: /^actions\/setup-java@/i,
    label: "setup-java",
    suggestion: "cache: 'gradle' # or 'maven'",
    pkgManagerUsage: /\b(mvn|mvnw|gradle|gradlew)\b/i,
    explicitCacheMatch: /\b(gradle|m2|maven)\b/i,
    cacheEnabledByDefault: () => false,
  },
];

const LIGHTWEIGHT_JOB_HINT = /\b(lint|format|prettier|eslint|docs|spell|label|comment|check|triage|markdown|title|pr-check|typecheck)\b/i;

/**
 * Analyzes parsed workflows for spend, caching, and reliability anti-patterns.
 * @param {Array<{ filename: string, path: string, content: string }>} files
 */
export function analyzeWorkflowFiles(files = []) {
  const parsedWorkflows = files.map((f) => parseWorkflowYaml(f.content, f.filename));
  const findings = [];

  for (const wf of parsedWorkflows) {
    const hasPrOrPush = wf.triggers.some((t) =>
      ["pull_request", "pull_request_target", "push"].includes(t)
    );
    const hasJobLevelConcurrency = wf.jobs.some((j) => j.hasConcurrency && j.cancelInProgress);

    // Rule 1: Missing concurrency cancel-in-progress
    if (hasPrOrPush && !(wf.hasConcurrency && wf.cancelInProgress) && !hasJobLevelConcurrency) {
      findings.push({
        ruleId: "missing-concurrency",
        severity: "high",
        file: wf.filename,
        workflow: wf.name,
        line: 1,
        title: "Missing `concurrency: cancel-in-progress: true`",
        detail: `Workflow "${wf.name}" runs on ${wf.triggers.join(", ")} without cancelling superseded runs when new commits are pushed.`,
        yamlFix: [
          "concurrency:",
          "  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}",
          "  cancel-in-progress: true",
        ].join("\n"),
      });
    }

    // Rule 1b: Double-triggering on EVERY PR commit (`push` without branch filter + `pull_request`)
    if (
      wf.triggers.includes("push") &&
      wf.triggers.includes("pull_request") &&
      !wf.pushHasBranchFilter
    ) {
      findings.push({
        ruleId: "duplicate-push-pr-trigger",
        severity: "high",
        file: wf.filename,
        workflow: wf.name,
        line: wf.onLine || 1,
        title: "Duplicate `push` + `pull_request` triggers run CI twice on every PR commit",
        detail: `Workflow "${wf.name}" triggers on both unfiltered \`push\` and \`pull_request\`. Every push to an open PR branch runs all jobs 2x — doubling CI cost!`,
        yamlFix: [
          "on:",
          "  push:",
          "    branches: [main] # only run push trigger on default branch",
          "  pull_request:",
        ].join("\n"),
      });
    }

    // Rule 2: Missing paths / paths-ignore on PR/push workflows with multiple jobs
    if (hasPrOrPush && !wf.hasPathsFilter && wf.jobs.length >= 2) {
      findings.push({
        ruleId: "missing-paths-ignore",
        severity: "low",
        file: wf.filename,
        workflow: wf.name,
        line: 1,
        title: "No `paths-ignore` filter for documentation-only edits",
        detail: `Workflow "${wf.name}" runs all ${wf.jobs.length} jobs even when only README/docs files change.`,
        yamlFix: [
          "on:",
          "  pull_request:",
          "    paths-ignore:",
          "      - '**.md'",
          "      - 'docs/**'",
          "      - 'LICENSE'",
        ].join("\n"),
      });
    }

    for (const job of wf.jobs) {
      if (job.usesReusableWorkflow) continue;

      // Rule 3: Missing timeout-minutes (default is 360 mins = 6 hours!)
      if (job.timeoutMinutes === null) {
        findings.push({
          ruleId: "missing-timeout",
          severity: "medium",
          file: wf.filename,
          workflow: wf.name,
          jobId: job.id,
          line: job.line,
          title: `Job \`${job.id}\` has no \`timeout-minutes\` (defaults to 360m)`,
          detail: "A hung test or network call can burn up to 6 hours of runner minutes before GitHub kills it.",
          yamlFix: `jobs:\n  ${job.id}:\n    timeout-minutes: 15`,
        });
      }

      const jobRunsText = job.steps.map((s) => `${s.run}\n${s.name}`).join("\n");
      const explicitCacheContext = job.steps
        .filter((s) => /^actions\/cache(@|\/restore@)/i.test(s.uses) || /rust-cache|gradle\/actions/i.test(s.uses))
        .map((s) => `${s.uses} ${s.with.path || ""} ${s.with.key || ""}`)
        .join("\n");

      for (const step of job.steps) {
        // Rule 4: Volatile cache keys containing github.sha / github.run_id / github.run_number
        if (/^actions\/cache(@|\/save@|\/restore@)/i.test(step.uses)) {
          const key = step.with.key || "";
          if (/github\.(sha|run_id|run_number)/i.test(key)) {
            findings.push({
              ruleId: "volatile-cache-key",
              severity: "high",
              file: wf.filename,
              workflow: wf.name,
              jobId: job.id,
              line: step.line,
              title: `Volatile cache key in \`${job.id}\` uses \`github.sha\` / \`run_id\``,
              detail: `Key \`${key}\` changes on every commit/run, creating write-only caches that thrash the 10 GB repo cap.`,
              yamlFix: [
                "- uses: actions/cache@v4",
                "  with:",
                "    path: ~/.cache/your-tool",
                "    key: ${{ runner.os }}-deps-${{ hashFiles('**/package-lock.json', '**/Cargo.lock') }}",
                "    restore-keys: |",
                "      ${{ runner.os }}-deps-",
              ].join("\n"),
            });
          } else if (key && !step.with["restore-keys"] && !/\/save@/i.test(step.uses)) {
            findings.push({
              ruleId: "missing-restore-keys",
              severity: "low",
              file: wf.filename,
              workflow: wf.name,
              jobId: job.id,
              line: step.line,
              title: `Cache step in \`${job.id}\` has no fallback \`restore-keys\``,
              detail: "Without `restore-keys`, any lockfile bump causes a full cold cache miss instead of a partial prefix restore.",
              yamlFix: `    restore-keys: |\n      ${key.replace(/\$\{\{[^}]*hashFiles[^}]*\}\}.*$/, "")}`,
            });
          }
        }

        // Rule 5: setup-* action without built-in caching
        for (const setup of SETUP_ACTIONS_WITH_CACHE) {
          if (!setup.pattern.test(step.uses)) continue;
          const explicitVal = String(step.with.cache ?? "").trim().toLowerCase();
          const hasCacheEnabled =
            (explicitVal && explicitVal !== "false") ||
            (!explicitVal && setup.cacheEnabledByDefault(step.uses));

          if (
            !hasCacheEnabled &&
            setup.pkgManagerUsage.test(jobRunsText) &&
            !setup.explicitCacheMatch.test(explicitCacheContext)
          ) {
            findings.push({
              ruleId: "setup-without-cache",
              severity: "medium",
              file: wf.filename,
              workflow: wf.name,
              jobId: job.id,
              line: step.line,
              title: `\`${setup.label}\` in \`${job.id}\` has caching disabled`,
              detail: `Enabling built-in \`cache\` in \`${setup.label}\` typically cuts dependency install steps by 40–75%.`,
              yamlFix: `- uses: ${step.uses}\n  with:\n    ${setup.suggestion}`,
            });
          }
        }

        // Rule 6: Full git clone (`fetch-depth: 0`) inside normal CI job
        if (/^actions\/checkout@/i.test(step.uses) && step.with["fetch-depth"] === "0") {
          const isReleaseOrVersionJob = /\b(release|changelog|semantic|publish|sonar|coverage)\b/i.test(
            `${wf.name} ${job.id} ${job.name}`
          );
          if (!isReleaseOrVersionJob) {
            findings.push({
              ruleId: "full-git-clone",
              severity: "low",
              file: wf.filename,
              workflow: wf.name,
              jobId: job.id,
              line: step.line,
              title: `Full git history clone (\`fetch-depth: 0\`) in \`${job.id}\``,
              detail: "Fetching entire git history slows checkout on large repos; remove `fetch-depth: 0` unless git log/blame is required.",
              yamlFix: `- uses: ${step.uses}\n  # default fetch-depth is 1 (shallow clone)`,
            });
          }
        }

        // Rule 8: actions/upload-artifact without retention-days (defaults to 90 days of paid storage!)
        if (/^actions\/upload-artifact@/i.test(step.uses) && !step.with["retention-days"]) {
          findings.push({
            ruleId: "artifact-default-retention",
            severity: "medium",
            file: wf.filename,
            workflow: wf.name,
            jobId: job.id,
            line: step.line,
            title: `\`upload-artifact\` in \`${job.id}\` uses default 90-day retention`,
            detail: "Artifacts default to 90 days of storage billing. Set `retention-days: 7` (or `5`) for build/test artifacts to cut storage bloat by ~92%.",
            yamlFix: `- uses: ${step.uses}\n  with:\n    retention-days: 7`,
          });
        }

        // Rule 9: docker/build-push-action without GHA/registry layer caching
        if (/^docker\/build-push-action@/i.test(step.uses) && !step.with["cache-from"]) {
          findings.push({
            ruleId: "docker-no-build-cache",
            severity: "medium",
            file: wf.filename,
            workflow: wf.name,
            jobId: job.id,
            line: step.line,
            title: `Docker build in \`${job.id}\` has no layer cache (\`cache-from\`)`,
            detail: "Rebuilding Docker layers from scratch on ephemeral runners wastes minutes on every run. Enable BuildKit `type=gha` caching.",
            yamlFix: `- uses: ${step.uses}\n  with:\n    cache-from: type=gha\n    cache-to: type=gha,mode=max`,
          });
        }

        // Rule 10: Third-party action pinned to mutable branch (@main / @master)
        if (
          step.uses &&
          !step.uses.startsWith("./") &&
          !step.uses.startsWith("docker://") &&
          /@(main|master|HEAD)$/i.test(step.uses)
        ) {
          findings.push({
            ruleId: "mutable-branch-action-ref",
            severity: "medium",
            file: wf.filename,
            workflow: wf.name,
            jobId: job.id,
            line: step.line,
            title: `Action \`${step.uses}\` references mutable branch`,
            detail: "Tracking `@main`/`@master` breaks reproducibility and risks supply-chain injection. Pin to a release tag or commit SHA (or use `gh actions-lock`).",
            yamlFix: `# Pin to a specific tag or commit SHA:\n- uses: ${step.uses.replace(/@(main|master|HEAD)$/i, "@v1")}`,
          });
        }
      }

      // Rule 7: macOS / Windows runner used for lightweight lint/docs/check jobs
      const runsOnLower = String(job.runsOn || "").toLowerCase();
      if (
        !runsOnLower.includes("self-hosted") &&
        (runsOnLower.includes("macos") || runsOnLower.includes("windows")) &&
        LIGHTWEIGHT_JOB_HINT.test(`${job.id} ${job.name}`)
      ) {
        const multiplier = runsOnLower.includes("macos") ? "10.3x" : "1.7x";
        findings.push({
          ruleId: "overprovisioned-os-runner",
          severity: "high",
          file: wf.filename,
          workflow: wf.name,
          jobId: job.id,
          line: job.line,
          title: `Lightweight job \`${job.id}\` runs on expensive \`${job.runsOn}\``,
          detail: `\`${job.runsOn}\` costs ${multiplier} more than \`ubuntu-latest\` (and up to 31x more than \`ubuntu-slim\`). Switch to Linux for OS-agnostic checks.`,
          yamlFix: `jobs:\n  ${job.id}:\n    runs-on: ubuntu-slim # $0.002/min (or ubuntu-latest at $0.006/min)`,
        });
      }
    }
  }

  return {
    scannedFiles: files.length,
    workflows: parsedWorkflows.map((w) => ({
      filename: w.filename,
      name: w.name,
      triggers: w.triggers,
      jobCount: w.jobs.length,
      hasConcurrency: w.hasConcurrency && w.cancelInProgress,
    })),
    findings,
  };
}
