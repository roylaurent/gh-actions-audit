/**
 * Formatting, math, and helper utilities (zero external dependencies).
 */

export function parseIsoMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function durationSeconds(startedAt, completedAt) {
  const s = parseIsoMs(startedAt);
  const c = parseIsoMs(completedAt);
  if (s === null || c === null || c < s) return 0;
  return (c - s) / 1000;
}

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

export function round(value, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / 1024 ** idx;
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

export function formatMinutes(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return "0m";
  if (minutes >= 1000) return `${(minutes / 1000).toFixed(1)}k m`;
  return `${round(minutes, 1)}m`;
}

export function formatUsd(usd) {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd >= 1000) return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `$${usd.toFixed(2)}`;
}

export function formatRate(usdPerMin) {
  if (!Number.isFinite(usdPerMin) || usdPerMin <= 0) return "$0.000";
  return `$${usdPerMin.toFixed(3)}`;
}

export function formatPct(ratio) {
  if (!Number.isFinite(ratio)) return "0.0%";
  return `${round(ratio * 100, 1)}%`;
}

export function truncate(str, maxLen) {
  const s = String(str ?? "");
  if (s.length <= maxLen) return s;
  if (maxLen <= 1) return s.slice(0, maxLen);
  return `${s.slice(0, maxLen - 1)}…`;
}

/**
 * Normalizes a GitHub Actions cache key into a logical prefix by stripping
 * trailing hashes, commit SHAs, numeric run IDs, and date stamps.
 *
 * Examples:
 * - "Linux-node-modules-e3b0c44298fc1c149afbf4c8996fb924" -> "Linux-node-modules-*"
 * - "cargo-target-abc1234-2026-11-27" -> "cargo-target-*"
 * - "setup-python-Linux-x64-pip-a1b2c3d4e5f6" -> "setup-python-Linux-x64-pip-*"
 * @param {string} key
 * @returns {string}
 */
export function normalizeCacheKeyPrefix(key) {
  const raw = String(key || "").trim();
  if (!raw) return "(empty)";

  // Replace long hex hashes (7+ chars, or 6+ mixed hex digit+letter), UUIDs, ISO dates, or long numeric run IDs
  const cleaned = raw
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "*")
    .replace(/\b20\d{2}[-_]?\d{2}[-_]?\d{2}\b/g, "*")
    .replace(/(?<=[-_/:\s])(?:(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{6,64}|[0-9a-f]{7,64})(?=$|[-_/:\s])/gi, "*")
    .replace(/(?<=[-_/:\s])\d{6,}(?=$|[-_/:\s])/g, "*")
    .replace(/\*([-_/:]\*)+/g, "*");

  // Collapse trailing wildcard markers nicely
  return cleaned;
}

/**
 * Parses a git remote URL into "owner/repo".
 * Supports HTTPS and SSH formats for github.com or custom hosts.
 * @param {string} remoteUrl
 * @returns {{ host: string, owner: string, repo: string, fullName: string } | null}
 */
export function parseGitRemote(remoteUrl) {
  const trimmed = String(remoteUrl || "").trim();
  if (!trimmed) return null;

  // git@github.com:owner/repo.git
  const sshMatch = trimmed.match(/^git@([^:]+):([^/]+)\/(.+?)(?:\.git)?$/);
  if (sshMatch) {
    return {
      host: sshMatch[1],
      owner: sshMatch[2],
      repo: sshMatch[3],
      fullName: `${sshMatch[2]}/${sshMatch[3]}`,
    };
  }

  // https://github.com/owner/repo.git or ssh://git@github.com/owner/repo.git
  try {
    const parsed = new URL(trimmed);
    const parts = parsed.pathname.replace(/^\/+/, "").replace(/\.git$/, "").split("/");
    if (parts.length >= 2 && parts[0] && parts[1]) {
      return {
        host: parsed.hostname,
        owner: parts[0],
        repo: parts[1],
        fullName: `${parts[0]}/${parts[1]}`,
      };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Runs async tasks with bounded concurrency.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));

  async function runWorker() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}
