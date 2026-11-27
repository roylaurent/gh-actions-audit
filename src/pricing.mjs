/**
 * GitHub Actions runner pricing & classification (2026 rates by default).
 *
 * Standard GitHub-hosted runner per-minute USD rates (2026):
 * - Linux 1-core slim: $0.002/min
 * - Linux 2-core arm64: $0.005/min
 * - Linux 2-core x64: $0.006/min
 * - Windows 2-core: $0.010/min
 * - macOS 3/4-core: $0.062/min
 *
 * Legacy pre-2026 rates ($0.008 Linux / $0.016 Windows / $0.080 macOS) are
 * supported via `--legacy-rates`, and custom JSON rate overrides via `--rates`.
 */

export const DEFAULT_RATES_2026 = Object.freeze({
  linux_slim: 0.002,
  linux_arm: 0.005,
  linux: 0.006,
  linux_4core: 0.012,
  linux_8core: 0.022,
  linux_16core: 0.042,
  linux_32core: 0.082,
  linux_64core: 0.162,
  windows: 0.010,
  windows_4core: 0.022,
  windows_8core: 0.042,
  windows_16core: 0.082,
  windows_32core: 0.162,
  windows_64core: 0.322,
  macos: 0.062,
  macos_large: 0.077,
  macos_xlarge: 0.102,
  self_hosted: 0.0,
});

export const LEGACY_RATES = Object.freeze({
  linux_slim: 0.002,
  linux_arm: 0.005,
  linux: 0.008,
  linux_4core: 0.016,
  linux_8core: 0.032,
  linux_16core: 0.064,
  linux_32core: 0.128,
  linux_64core: 0.256,
  windows: 0.016,
  windows_4core: 0.032,
  windows_8core: 0.064,
  windows_16core: 0.128,
  windows_32core: 0.256,
  windows_64core: 0.512,
  macos: 0.080,
  macos_large: 0.120,
  macos_xlarge: 0.160,
  self_hosted: 0.0,
});

export const REPO_CACHE_LIMIT_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB default GitHub repo cache cap

/**
 * Classifies a GitHub Actions job's runner into a normalized tier & OS family.
 * @param {string[]} labels
 * @param {string} [runnerName]
 * @returns {{ tier: string, os: string, hosted: boolean, label: string }}
 */
export function classifyRunner(labels = [], runnerName = "") {
  const normalized = (labels || []).map((l) => String(l).toLowerCase().trim());
  const joined = `${normalized.join(" ")} ${String(runnerName || "").toLowerCase()}`;

  if (normalized.includes("self-hosted")) {
    const os = joined.includes("macos") || joined.includes("darwin")
      ? "macOS"
      : joined.includes("windows")
        ? "Windows"
        : "Linux";
    return {
      tier: "self_hosted",
      os,
      hosted: false,
      label: normalized.join(", ") || "self-hosted",
    };
  }

  // Detect macOS
  if (normalized.some((l) => l.startsWith("macos") || l.includes("macos"))) {
    if (joined.includes("xlarge") || joined.includes("m2pro") || joined.includes("12-core")) {
      return { tier: "macos_xlarge", os: "macOS", hosted: true, label: normalized[0] || "macos-xlarge" };
    }
    if (joined.includes("-large") && !joined.includes("xlarge")) {
      return { tier: "macos_large", os: "macOS", hosted: true, label: normalized[0] || "macos-large" };
    }
    return { tier: "macos", os: "macOS", hosted: true, label: normalized[0] || "macos-latest" };
  }

  // Detect Windows
  if (normalized.some((l) => l.startsWith("windows") || l.includes("windows"))) {
    const coreMatch = joined.match(/\b(64|32|16|8|4)[-_]?(cores?|vcpus?|cpus?)\b/);
    if (coreMatch) {
      return {
        tier: `windows_${coreMatch[1]}core`,
        os: "Windows",
        hosted: true,
        label: normalized[0] || `windows-${coreMatch[1]}core`,
      };
    }
    return { tier: "windows", os: "Windows", hosted: true, label: normalized[0] || "windows-latest" };
  }

  // Detect Linux variants
  if (normalized.some((l) => l.includes("slim"))) {
    return { tier: "linux_slim", os: "Linux", hosted: true, label: normalized[0] || "ubuntu-slim" };
  }

  const coreMatch = joined.match(/\b(64|32|16|8|4)[-_]?(cores?|vcpus?|cpus?)\b/);
  if (coreMatch) {
    return {
      tier: `linux_${coreMatch[1]}core`,
      os: "Linux",
      hosted: true,
      label: normalized[0] || `ubuntu-${coreMatch[1]}core`,
    };
  }

  if (normalized.some((l) => l.includes("arm") || l.includes("arm64"))) {
    return { tier: "linux_arm", os: "Linux", hosted: true, label: normalized[0] || "ubuntu-24.04-arm" };
  }

  // Default GitHub-hosted standard runner is Linux 2-core
  return {
    tier: "linux",
    os: "Linux",
    hosted: true,
    label: normalized[0] || "ubuntu-latest",
  };
}

/**
 * Returns the USD per-minute rate for a runner tier.
 * @param {string} tier
 * @param {Record<string, number>} rates
 * @returns {number}
 */
export function getRatePerMinute(tier, rates = DEFAULT_RATES_2026) {
  if (typeof rates[tier] === "number") return rates[tier];
  return rates.linux ?? DEFAULT_RATES_2026.linux;
}

/**
 * Computes billed minutes for a single GitHub Actions job.
 * GitHub rounds each completed job UP to the nearest whole minute (minimum 1 if > 0s).
 * @param {number} durationSeconds
 * @returns {number}
 */
export function computeBilledMinutes(durationSeconds) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  return Math.ceil(durationSeconds / 60);
}
