/**
 * Zero-dependency GitHub REST API client for gh-actions-audit.
 * Automatically resolves credentials from CLI flags, env vars, or `gh auth token`.
 * Includes transient error retries, timeouts, safe cross-origin redirect handling
 * for job logs, and optional progress callbacks.
 */

import { execFileSync } from "node:child_process";
import { mapWithConcurrency, parseGitRemote } from "./utils.mjs";

const DEFAULT_API_URL = "https://api.github.com";
const API_VERSION = "2022-11-28";
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Attempts to resolve a GitHub auth token from flag, environment, or `gh auth token`.
 * @param {string | undefined} explicitToken
 * @returns {{ token: string | null, source: string }}
 */
export function resolveAuthToken(explicitToken) {
  if (explicitToken) return { token: explicitToken.trim(), source: "--token" };
  if (process.env.GH_TOKEN) return { token: process.env.GH_TOKEN.trim(), source: "GH_TOKEN" };
  if (process.env.GITHUB_TOKEN) return { token: process.env.GITHUB_TOKEN.trim(), source: "GITHUB_TOKEN" };

  try {
    const out = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    if (out) return { token: out, source: "gh auth token" };
  } catch {
    // `gh` CLI not installed or not authenticated; continue unauthenticated
  }
  return { token: null, source: "none" };
}

/**
 * Resolves owner/repo from explicit argument or local git remotes (origin, then upstream, then first remote).
 * @param {string | undefined} explicitRepo
 * @param {string} [cwd]
 * @returns {{ owner: string, repo: string, fullName: string, host?: string } | null}
 */
export function resolveRepo(explicitRepo, cwd = process.cwd()) {
  if (explicitRepo) {
    const trimmed = explicitRepo.trim();
    const fromUrl = parseGitRemote(trimmed);
    if (fromUrl) return fromUrl;

    const cleaned = trimmed.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
    const parts = cleaned.split("/").filter(Boolean);
    if (parts.length === 2 && !/\s/.test(cleaned)) {
      return { owner: parts[0], repo: parts[1], fullName: `${parts[0]}/${parts[1]}` };
    }
    throw new Error(
      `Invalid repository "${explicitRepo}". Expected "owner/repo" (e.g. "vercel/next.js") or a GitHub URL.\n` +
        `Tip: Run \`gh-actions-audit --help\` to see available commands like \`lint-yaml\` and \`prune-caches\`.`
    );
  }

  for (const remoteName of ["origin", "upstream"]) {
    try {
      const remoteUrl = execFileSync("git", ["remote", "get-url", remoteName], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
      }).trim();
      const parsed = parseGitRemote(remoteUrl);
      if (parsed) return parsed;
    } catch {
      // Try next remote
    }
  }
  return null;
}

/**
 * Resolves the GitHub REST API base URL.
 * @param {string | undefined} explicitApiUrl
 * @param {string | undefined} host
 */
export function resolveApiUrl(explicitApiUrl, host) {
  if (explicitApiUrl) return explicitApiUrl.replace(/\/+$/, "");
  const effectiveHost = process.env.GH_HOST || host;
  if (effectiveHost && effectiveHost !== "github.com") {
    return `https://${effectiveHost.replace(/^https?:\/\//, "").replace(/\/+$/, "")}/api/v3`;
  }
  return DEFAULT_API_URL;
}

export class GitHubClient {
  /**
   * @param {{
   *   token?: string | null,
   *   apiUrl?: string,
   *   fetchImpl?: typeof fetch,
   *   timeoutMs?: number,
   *   maxRetries?: number,
   *   onProgress?: (msg: string) => void
   * }} opts
   */
  constructor(opts = {}) {
    this.token = opts.token || null;
    this.apiUrl = (opts.apiUrl || DEFAULT_API_URL).replace(/\/+$/, "");
    this.fetch = opts.fetchImpl || globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 30000;
    this.maxRetries = opts.maxRetries ?? 2;
    this.onProgress = typeof opts.onProgress === "function" ? opts.onProgress : () => {};
    this.requests = 0;
    this.rateLimit = { limit: null, remaining: null, resetAt: null };
    this.warnings = [];
  }

  headers(accept = "application/vnd.github+json") {
    const h = {
      Accept: accept,
      "User-Agent": "gh-actions-audit/1.0.0",
      "X-GitHub-Api-Version": API_VERSION,
    };
    if (this.token) {
      h.Authorization = `Bearer ${this.token}`;
    }
    return h;
  }

  updateRateLimit(res) {
    if (!res?.headers || typeof res.headers.get !== "function") return;
    const limit = Number(res.headers.get("x-ratelimit-limit"));
    const remaining = Number(res.headers.get("x-ratelimit-remaining"));
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    if (Number.isFinite(limit) && limit > 0) this.rateLimit.limit = limit;
    if (Number.isFinite(remaining)) this.rateLimit.remaining = remaining;
    if (Number.isFinite(reset) && reset > 0) this.rateLimit.resetAt = new Date(reset * 1000).toISOString();
  }

  async fetchWithRetry(url, init) {
    let lastErr = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      this.requests++;
      try {
        const signal =
          typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
            ? AbortSignal.timeout(this.timeoutMs)
            : undefined;
        const res = await this.fetch(url, signal ? { ...init, signal } : init);
        this.updateRateLimit(res);

        if (RETRYABLE_STATUSES.has(res.status) && attempt < this.maxRetries) {
          const retryAfterSec = Number(res.headers?.get?.("retry-after"));
          const delayMs =
            Number.isFinite(retryAfterSec) && retryAfterSec > 0
              ? Math.min(retryAfterSec * 1000, 10000)
              : 400 * 2 ** attempt;
          await sleep(delayMs);
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt < this.maxRetries) {
          await sleep(400 * 2 ** attempt);
          continue;
        }
      }
    }
    throw new Error(`Network request failed for ${url}: ${lastErr?.message || "unknown error"}`);
  }

  /**
   * Performs a JSON API request.
   * @param {string} path
   * @param {{ method?: string, allow403?: boolean, allow404?: boolean }} [opts]
   */
  async requestJson(path, opts = {}) {
    const url = path.startsWith("http") ? path : `${this.apiUrl}${path}`;
    const res = await this.fetchWithRetry(url, {
      method: opts.method || "GET",
      headers: this.headers(),
    });

    if (res.status === 204) return null;
    if (res.status === 403 && opts.allow403) return { __errorStatus: 403, __errorBody: await res.text() };
    if (res.status === 404 && opts.allow404) return { __errorStatus: 404, __errorBody: await res.text() };

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      let message = `GitHub API ${res.status} ${res.statusText} for ${path}`;
      try {
        const parsed = JSON.parse(bodyText);
        if (parsed?.message) message += `: ${parsed.message}`;
      } catch {
        if (bodyText) message += `: ${bodyText.slice(0, 200)}`;
      }
      if (res.status === 401) {
        message += "\nHint: Your token is invalid or expired. Re-authenticate with `gh auth login` or update GITHUB_TOKEN.";
      } else if (res.status === 403 && this.rateLimit.remaining === 0) {
        message += `\nHint: GitHub API rate limit exhausted (resets at ${this.rateLimit.resetAt || "soon"}). Pass a GITHUB_TOKEN for 5,000 req/hr.`;
      } else if (res.status === 404) {
        message += "\nHint: Verify the repository name and ensure your token can access it (private repos require `repo` or fine-grained `actions:read`).";
      }
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }

    return res.json();
  }

  /**
   * Downloads raw text (e.g., job logs).
   * Handles GitHub's 302 redirect to Azure Blob Storage cleanly without forwarding
   * GitHub API / Authorization headers to the signed storage URL.
   * @param {string} path
   */
  async requestText(path) {
    const url = path.startsWith("http") ? path : `${this.apiUrl}${path}`;
    const res = await this.fetchWithRetry(url, {
      method: "GET",
      headers: this.headers("application/vnd.github+json"),
      redirect: "manual",
    });

    if (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) {
      const location = res.headers?.get?.("location");
      if (!location) return null;
      const redirected = await this.fetchWithRetry(location, {
        method: "GET",
        headers: { "User-Agent": "gh-actions-audit/1.0.0" },
        redirect: "follow",
      });
      if (!redirected.ok) return null;
      return redirected.text();
    }

    if (!res.ok) return null;
    return res.text();
  }

  async getRepo(owner, repo) {
    return this.requestJson(`/repos/${owner}/${repo}`);
  }

  /**
   * Lists workflow runs created within the last `days` days up to `maxRuns`.
   */
  async listWorkflowRuns(owner, repo, { days = 14, maxRuns = 100, branch = null } = {}) {
    const since = new Date(Date.now() - days * 86400 * 1000);
    const sinceIso = since.toISOString().slice(0, 10);
    const runs = [];
    let page = 1;
    const perPage = Math.min(100, maxRuns);

    while (runs.length < maxRuns) {
      const params = new URLSearchParams({
        per_page: String(perPage),
        page: String(page),
        created: `>=${sinceIso}`,
      });
      if (branch) params.set("branch", branch);

      const data = await this.requestJson(`/repos/${owner}/${repo}/actions/runs?${params}`);
      const batch = data?.workflow_runs || [];
      if (!batch.length) break;

      for (const run of batch) {
        if (runs.length >= maxRuns) break;
        runs.push(run);
      }

      this.onProgress(`Fetched ${runs.length} workflow run(s)…`);
      if (batch.length < perPage) break;
      page++;
    }

    return {
      runs,
      totalCount: runs.length,
      hitMaxRuns: runs.length >= maxRuns,
      sinceDate: sinceIso,
    };
  }

  /**
   * Fetches all jobs for a single workflow run.
   */
  async listRunJobs(owner, repo, runId) {
    const jobs = [];
    let page = 1;
    while (true) {
      const data = await this.requestJson(
        `/repos/${owner}/${repo}/actions/runs/${runId}/jobs?filter=all&per_page=100&page=${page}`,
        { allow404: true }
      );
      if (!data || data.__errorStatus) break;
      const batch = data.jobs || [];
      jobs.push(...batch);
      if (batch.length < 100) break;
      page++;
    }
    return jobs;
  }

  /**
   * Fetches jobs for multiple runs concurrently.
   */
  async listJobsForRuns(owner, repo, runs, { concurrency = 6 } = {}) {
    const completedRuns = runs.filter((r) => r.status === "completed" || r.status === "in_progress");
    let completed = 0;
    const jobsByRun = await mapWithConcurrency(completedRuns, concurrency, async (run) => {
      const jobs = await this.listRunJobs(owner, repo, run.id);
      completed++;
      if (completed === completedRuns.length || completed % 10 === 0) {
        this.onProgress(`Inspecting jobs (${completed}/${completedRuns.length} runs)…`);
      }
      return { runId: run.id, jobs };
    });
    const map = new Map();
    for (const item of jobsByRun) {
      map.set(item.runId, item.jobs);
    }
    return map;
  }

  /**
   * Fetches repository cache usage summary & cache entry list.
   */
  async getCacheData(owner, repo, { maxCaches = 500 } = {}) {
    const usage = await this.requestJson(`/repos/${owner}/${repo}/actions/cache/usage`, {
      allow403: true,
      allow404: true,
    });

    if (!usage || usage.__errorStatus) {
      this.warnings.push(
        "Could not read GitHub Actions cache API (requires an auth token with `actions:read` or `repo` scope). Cache diagnostics skipped."
      );
      return { available: false, usage: null, caches: [] };
    }

    const caches = [];
    let page = 1;
    while (caches.length < maxCaches) {
      const data = await this.requestJson(
        `/repos/${owner}/${repo}/actions/caches?per_page=100&page=${page}&sort=last_accessed_at&direction=desc`,
        { allow403: true, allow404: true }
      );
      if (!data || data.__errorStatus) break;
      const batch = data.actions_caches || [];
      if (!batch.length) break;
      for (const c of batch) {
        if (caches.length >= maxCaches) break;
        caches.push(c);
      }
      if (batch.length < 100) break;
      page++;
    }

    return {
      available: true,
      usage,
      caches,
    };
  }

  /**
   * Downloads logs for a bounded sample of completed jobs.
   */
  async sampleJobLogs(owner, repo, jobs, { maxLogs = 15, concurrency = 4 } = {}) {
    const candidates = jobs
      .filter((j) => j.status === "completed")
      .slice(0, maxLogs);

    if (candidates.length > 0) {
      this.onProgress(`Downloading ${candidates.length} job log(s) for empirical cache hit-rate analysis…`);
    }

    const results = await mapWithConcurrency(candidates, concurrency, async (job) => {
      const text = await this.requestText(`/repos/${owner}/${repo}/actions/jobs/${job.id}/logs`);
      return { jobId: job.id, jobName: job.name, workflowName: job.workflow_name, text };
    });

    return results.filter((r) => typeof r.text === "string" && r.text.length > 0);
  }

  /**
   * Fetches workflow YAML files directly from the repository via GitHub Contents API.
   */
  async fetchRemoteWorkflows(owner, repo, ref) {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const entries = await this.requestJson(`/repos/${owner}/${repo}/contents/.github/workflows${query}`, {
      allow403: true,
      allow404: true,
    });
    if (!Array.isArray(entries)) return [];

    const yamlFiles = entries.filter(
      (f) => f.type === "file" && /\.ya?ml$/i.test(f.name)
    );

    const files = await mapWithConcurrency(yamlFiles, 4, async (file) => {
      const detail = await this.requestJson(
        `/repos/${owner}/${repo}/contents/${encodeURIComponent(file.path).replace(/%2F/g, "/")}${query}`,
        { allow403: true, allow404: true }
      );
      if (!detail || detail.__errorStatus) return null;
      let content = "";
      if (detail.content) {
        content = Buffer.from(detail.content, "base64").toString("utf8");
      } else if (detail.download_url) {
        content = (await this.requestText(detail.download_url)) || "";
      }
      if (!content) return null;
      return { filename: file.name, path: file.path, content };
    });

    return files.filter(Boolean);
  }

  /**
   * Lists active GitHub Actions artifacts for storage bloat analysis.
   */
  async getArtifactsData(owner, repo, { maxArtifacts = 200 } = {}) {
    const artifacts = [];
    let page = 1;
    while (artifacts.length < maxArtifacts) {
      const data = await this.requestJson(
        `/repos/${owner}/${repo}/actions/artifacts?per_page=100&page=${page}`,
        { allow403: true, allow404: true }
      );
      if (!data || data.__errorStatus) {
        return { available: false, artifacts: [] };
      }
      const batch = data.artifacts || [];
      if (!batch.length) break;
      for (const a of batch) {
        if (artifacts.length >= maxArtifacts) break;
        artifacts.push(a);
      }
      if (batch.length < 100) break;
      page++;
    }
    return { available: true, artifacts };
  }

  /**
   * Lists recently active repositories inside a GitHub organization.
   */
  async listOrgRepos(org, { maxRepos = 20, includeArchived = false } = {}) {
    const repos = [];
    let page = 1;
    while (repos.length < maxRepos) {
      const data = await this.requestJson(
        `/orgs/${encodeURIComponent(org)}/repos?sort=pushed&direction=desc&per_page=100&page=${page}`,
        { allow404: true }
      );
      if (!data || data.__errorStatus || !Array.isArray(data) || !data.length) break;
      for (const r of data) {
        if (!includeArchived && r.archived) continue;
        repos.push(r);
        if (repos.length >= maxRepos) break;
      }
      if (data.length < 100) break;
      page++;
    }
    return repos;
  }

  /**
   * Deletes a single cache entry by ID.
   */
  async deleteCache(owner, repo, cacheId) {
    await this.requestJson(`/repos/${owner}/${repo}/actions/caches/${cacheId}`, {
      method: "DELETE",
    });
  }
}
