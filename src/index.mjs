/**
 * Programmatic API orchestrator for gh-actions-audit.
 */

import fs from "node:fs";
import path from "node:path";
import { analyzeCaches } from "./analyzers/cache.mjs";
import { analyzeArtifacts, analyzeTrendsAndQueue, computeHealthScore } from "./analyzers/health.mjs";
import { aggregateOrgReports, buildDemoOrgReport, summarizeSingleAuditForOrg } from "./analyzers/org.mjs";
import { buildRecommendations } from "./analyzers/recommendations.mjs";
import { analyzeSpend } from "./analyzers/spend.mjs";
import { analyzeStepsAndReliability } from "./analyzers/steps.mjs";
import { analyzeWorkflowFiles, loadLocalWorkflows } from "./analyzers/yaml.mjs";
import { buildDemoDataset } from "./demo.mjs";
import { GitHubClient, resolveApiUrl, resolveAuthToken, resolveRepo } from "./github-client.mjs";
import { DEFAULT_RATES_2026, LEGACY_RATES, REPO_CACHE_LIMIT_BYTES } from "./pricing.mjs";
import { mapWithConcurrency } from "./utils.mjs";

export const VERSION = "1.0.0";
const GIB = 1024 * 1024 * 1024;

/**
 * Loads custom per-minute pricing overrides if provided.
 */
export function resolveRates({ legacyRates = false, ratesFile = null } = {}) {
  const base = legacyRates ? { ...LEGACY_RATES } : { ...DEFAULT_RATES_2026 };
  let profile = legacyRates ? "legacy (pre-2026)" : "github-2026";
  if (ratesFile) {
    if (!fs.existsSync(ratesFile)) {
      throw new Error(`Custom rates file not found: "${ratesFile}"`);
    }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(ratesFile, "utf8"));
    } catch (err) {
      throw new Error(`Invalid JSON in custom rates file "${ratesFile}": ${err.message}`);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Custom rates file "${ratesFile}" must be a JSON object mapping tier names to USD/min numbers.`);
    }
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        base[k] = v;
      }
    }
    profile = `custom (${path.basename(ratesFile)})`;
  }
  return { rates: base, profile };
}

/**
 * Runs a complete GitHub Actions audit (live API or deterministic `--demo`).
 */
export async function runAudit(options = {}) {
  const {
    repo: repoArg,
    days = 14,
    maxRuns = 100,
    branch = null,
    token: tokenArg,
    apiUrl: apiUrlArg,
    deepLogs = false,
    maxLogs = 15,
    workflowsDir = ".github/workflows",
    remoteWorkflows = false,
    legacyRates = false,
    ratesFile = null,
    cacheLimitGb = 10,
    staleDays = 5,
    demo = false,
    cwd = process.cwd(),
    onProgress = () => {},
    fetchImpl,
  } = options;

  const { rates, profile: pricingProfile } = resolveRates({ legacyRates, ratesFile });
  const limitBytes =
    Number.isFinite(cacheLimitGb) && cacheLimitGb > 0
      ? Math.round(cacheLimitGb * GIB)
      : REPO_CACHE_LIMIT_BYTES;

  if (demo) {
    const d = buildDemoDataset();
    const spend = analyzeSpend({
      runs: d.runs,
      jobsByRun: d.jobsByRun,
      rates,
      days,
      hitMaxRuns: false,
      isPrivate: d.repoInfo.private,
    });
    const cache = analyzeCaches({
      available: d.cacheData.available,
      usage: d.cacheData.usage,
      caches: d.cacheData.caches,
      defaultBranch: d.repoInfo.default_branch,
      jobLogs: d.jobLogs,
      limitBytes,
      staleDays,
      nowMs: d.nowMs,
    });
    const artifacts = analyzeArtifacts({
      available: d.artifactsData.available,
      artifacts: d.artifactsData.artifacts,
      nowMs: d.nowMs,
    });
    const reliability = analyzeStepsAndReliability({
      runs: d.runs,
      jobsByRun: d.jobsByRun,
      rates,
      monthlyFactor: spend.monthlyFactor,
    });
    const trends = analyzeTrendsAndQueue({
      runs: d.runs,
      jobsByRun: d.jobsByRun,
      rates,
    });
    const yaml = analyzeWorkflowFiles(d.workflowFiles);
    const recommendations = buildRecommendations({ spend, cache, reliability, yaml, artifacts });
    const health = computeHealthScore({ spend, cache, reliability, yaml, trends, artifacts });

    return {
      meta: {
        version: VERSION,
        generatedAt: new Date(d.nowMs).toISOString(),
        repo: d.repoInfo.full_name,
        demo: true,
        pricingProfile,
        authSource: "demo",
        apiRequests: 0,
        rateLimitRemaining: null,
      },
      warnings: [],
      health,
      spend,
      cache,
      artifacts,
      trends,
      reliability,
      yaml,
      recommendations,
    };
  }

  const repoInfoRef = resolveRepo(repoArg, cwd);
  if (!repoInfoRef) {
    throw new Error(
      "Could not detect GitHub repository.\n" +
        "  • Pass `--repo owner/repo` (e.g. `gh-actions-audit --repo vercel/next.js`)\n" +
        "  • Or run inside a cloned GitHub repository with an `origin` remote\n" +
        "  • Or preview without credentials via `gh-actions-audit --demo`"
    );
  }

  const { token, source: authSource } = resolveAuthToken(tokenArg);
  const apiUrl = resolveApiUrl(apiUrlArg, repoInfoRef.host);
  const client = new GitHubClient({ token, apiUrl, fetchImpl, onProgress });

  if (!token) {
    client.warnings.push(
      "Running unauthenticated (60 req/hr limit & cache API unavailable). Set GITHUB_TOKEN / GH_TOKEN or run `gh auth login`."
    );
  }

  onProgress(`Connecting to ${repoInfoRef.fullName}…`);

  // Fetch repo metadata, runs, cache data, and artifacts in parallel
  const [repoMeta, runsResult, cacheData, artifactsData] = await Promise.all([
    client.getRepo(repoInfoRef.owner, repoInfoRef.repo),
    client.listWorkflowRuns(repoInfoRef.owner, repoInfoRef.repo, { days, maxRuns, branch }),
    client.getCacheData(repoInfoRef.owner, repoInfoRef.repo),
    client.getArtifactsData(repoInfoRef.owner, repoInfoRef.repo),
  ]);

  if (runsResult.hitMaxRuns) {
    client.warnings.push(
      `Sample hit --max-runs ${maxRuns} before covering the full ${days}d window. Pass \`--max-runs 300\` for a wider sample.`
    );
  }

  const jobsByRun = await client.listJobsForRuns(
    repoInfoRef.owner,
    repoInfoRef.repo,
    runsResult.runs
  );

  // Optional empirical cache hit/miss log sampling
  let jobLogs = [];
  if (deepLogs) {
    const allJobs = [];
    for (const jobs of jobsByRun.values()) {
      for (const j of jobs) allJobs.push(j);
    }
    jobLogs = await client.sampleJobLogs(repoInfoRef.owner, repoInfoRef.repo, allJobs, {
      maxLogs,
    });
  }

  // Load workflow YAML files locally or remotely
  let workflowFiles = [];
  const resolvedLocalDir = path.isAbsolute(workflowsDir)
    ? workflowsDir
    : path.join(cwd, workflowsDir);

  if (!remoteWorkflows && fs.existsSync(resolvedLocalDir)) {
    workflowFiles = loadLocalWorkflows(resolvedLocalDir);
  } else {
    onProgress("Fetching .github/workflows from GitHub API…");
    workflowFiles = await client.fetchRemoteWorkflows(
      repoInfoRef.owner,
      repoInfoRef.repo,
      branch || repoMeta?.default_branch
    );
  }

  onProgress("Analyzing spend, cache health, queue latency, and workflow YAML…");

  const spend = analyzeSpend({
    runs: runsResult.runs,
    jobsByRun,
    rates,
    days,
    hitMaxRuns: runsResult.hitMaxRuns,
    isPrivate: Boolean(repoMeta?.private),
  });
  const cache = analyzeCaches({
    available: cacheData.available,
    usage: cacheData.usage,
    caches: cacheData.caches,
    defaultBranch: repoMeta?.default_branch || "main",
    jobLogs,
    limitBytes,
    staleDays,
  });
  const artifacts = analyzeArtifacts({
    available: artifactsData.available,
    artifacts: artifactsData.artifacts,
  });
  const reliability = analyzeStepsAndReliability({
    runs: runsResult.runs,
    jobsByRun,
    rates,
    monthlyFactor: spend.monthlyFactor,
  });
  const trends = analyzeTrendsAndQueue({
    runs: runsResult.runs,
    jobsByRun,
    rates,
  });
  const yaml = analyzeWorkflowFiles(workflowFiles);
  const recommendations = buildRecommendations({ spend, cache, reliability, yaml, artifacts });
  const health = computeHealthScore({ spend, cache, reliability, yaml, trends, artifacts });

  return {
    meta: {
      version: VERSION,
      generatedAt: new Date().toISOString(),
      repo: repoMeta?.full_name || repoInfoRef.fullName,
      demo: false,
      pricingProfile,
      authSource,
      apiRequests: client.requests,
      rateLimitRemaining: client.rateLimit.remaining,
    },
    warnings: client.warnings,
    health,
    spend,
    cache,
    artifacts,
    trends,
    reliability,
    yaml,
    recommendations,
  };
}

/**
 * Audits the most recently active repositories in a GitHub Organization.
 */
export async function runOrgAudit(options = {}) {
  const {
    org,
    top = 15,
    days = 14,
    maxRuns = 40,
    token: tokenArg,
    apiUrl: apiUrlArg,
    legacyRates = false,
    ratesFile = null,
    cacheLimitGb = 10,
    demo = false,
    onProgress = () => {},
    fetchImpl,
  } = options;

  if (demo) {
    return buildDemoOrgReport();
  }

  if (!org) {
    throw new Error("Missing organization name. Usage: `gh-actions-audit org <org-name>` or `gh-actions-audit org --demo`.");
  }

  const { token } = resolveAuthToken(tokenArg);
  const apiUrl = resolveApiUrl(apiUrlArg);
  const client = new GitHubClient({ token, apiUrl, fetchImpl, onProgress });

  onProgress(`Listing top ${top} active repositories in ${org}…`);
  const repoList = await client.listOrgRepos(org, { maxRepos: top });
  if (!repoList.length) {
    throw new Error(`No active repositories found in organization "${org}" (or check token permissions).`);
  }

  const summaries = [];
  const failedRepos = [];
  let done = 0;

  await mapWithConcurrency(repoList, 3, async (r) => {
    try {
      const report = await runAudit({
        repo: r.full_name,
        days,
        maxRuns,
        token: tokenArg,
        apiUrl: apiUrlArg,
        remoteWorkflows: true,
        legacyRates,
        ratesFile,
        cacheLimitGb,
        fetchImpl,
      });
      summaries.push(summarizeSingleAuditForOrg(report));
    } catch (err) {
      failedRepos.push({ repo: r.full_name, error: err.message });
    } finally {
      done++;
      onProgress(`Audited ${done}/${repoList.length} repos in ${org}…`);
    }
  });

  return aggregateOrgReports({ org, demo: false, days, repos: summaries, failedRepos });
}

/**
 * Evaluates optional CI quality/budget policy gates and returns violations.
 */
export function evaluatePolicyGates(
  report,
  { failOnCachePct = 0, failOnWasteUsd = 0, failOnScoreBelow = 0 } = {}
) {
  const failures = [];
  if (failOnCachePct > 0 && report.cache.available) {
    const pct = report.cache.utilizationPct * 100;
    if (pct >= failOnCachePct) {
      failures.push(
        `Cache utilization ${pct.toFixed(1)}% exceeded threshold ${failOnCachePct}%.`
      );
    }
  }
  if (failOnWasteUsd > 0) {
    const savingsUsd = report.recommendations.summary.estimatedMonthlySavingsUsd;
    if (savingsUsd >= failOnWasteUsd) {
      failures.push(
        `Estimated monthly CI waste $${savingsUsd.toFixed(2)}/mo exceeded threshold $${failOnWasteUsd}/mo.`
      );
    }
  }
  if (failOnScoreBelow > 0 && report.health) {
    if (report.health.score < failOnScoreBelow) {
      failures.push(
        `CI Health Score ${report.health.score} (${report.health.grade}) is below minimum threshold ${failOnScoreBelow}.`
      );
    }
  }
  return failures;
}

/**
 * Lists or deletes stale & never-reused GitHub Actions caches.
 */
export async function runPruneCaches(options = {}) {
  const {
    repo: repoArg,
    token: tokenArg,
    apiUrl: apiUrlArg,
    apply = false,
    staleDays = 5,
    cacheLimitGb = 10,
    demo = false,
    cwd = process.cwd(),
    onProgress = () => {},
    fetchImpl,
  } = options;

  const limitBytes =
    Number.isFinite(cacheLimitGb) && cacheLimitGb > 0
      ? Math.round(cacheLimitGb * GIB)
      : REPO_CACHE_LIMIT_BYTES;

  if (demo) {
    const d = buildDemoDataset();
    const cache = analyzeCaches({
      available: d.cacheData.available,
      usage: d.cacheData.usage,
      caches: d.cacheData.caches,
      defaultBranch: d.repoInfo.default_branch,
      limitBytes,
      staleDays,
      nowMs: d.nowMs,
    });
    return {
      repo: d.repoInfo.full_name,
      demo: true,
      applied: false,
      staleDays,
      deletedCount: 0,
      reclaimedBytes: cache.pruneCandidates.reduce((s, c) => s + c.sizeBytes, 0),
      candidates: cache.pruneCandidates,
    };
  }

  const repoInfoRef = resolveRepo(repoArg, cwd);
  if (!repoInfoRef) {
    throw new Error("Could not detect repository. Pass `--repo owner/repo` or run inside a git repo.");
  }
  const { token } = resolveAuthToken(tokenArg);
  if (!token) {
    throw new Error(
      "Inspecting/pruning caches requires authentication.\n" +
        "Set GITHUB_TOKEN / GH_TOKEN (with `actions:read`, or `actions:write` for --apply) or run `gh auth login`."
    );
  }

  const apiUrl = resolveApiUrl(apiUrlArg, repoInfoRef.host);
  const client = new GitHubClient({ token, apiUrl, fetchImpl, onProgress });

  onProgress(`Scanning caches in ${repoInfoRef.fullName}…`);
  const [repoMeta, cacheData] = await Promise.all([
    client.getRepo(repoInfoRef.owner, repoInfoRef.repo),
    client.getCacheData(repoInfoRef.owner, repoInfoRef.repo),
  ]);

  if (!cacheData.available) {
    throw new Error(
      "Could not read GitHub Actions caches. Ensure your token has `actions:read` (and `actions:write` when using `--apply`)."
    );
  }

  const analyzed = analyzeCaches({
    available: true,
    usage: cacheData.usage,
    caches: cacheData.caches,
    defaultBranch: repoMeta?.default_branch || "main",
    limitBytes,
    staleDays,
  });

  let deletedCount = 0;
  let deletedBytes = 0;

  if (apply) {
    for (let i = 0; i < analyzed.pruneCandidates.length; i++) {
      const c = analyzed.pruneCandidates[i];
      onProgress(`Deleting cache ${i + 1}/${analyzed.pruneCandidates.length} (#${c.id})…`);
      await client.deleteCache(repoInfoRef.owner, repoInfoRef.repo, c.id);
      deletedCount++;
      deletedBytes += c.sizeBytes;
    }
  }

  return {
    repo: repoMeta?.full_name || repoInfoRef.fullName,
    demo: false,
    applied: apply,
    staleDays,
    deletedCount,
    reclaimedBytes: apply
      ? deletedBytes
      : analyzed.pruneCandidates.reduce((s, c) => s + c.sizeBytes, 0),
    candidates: analyzed.pruneCandidates,
  };
}
