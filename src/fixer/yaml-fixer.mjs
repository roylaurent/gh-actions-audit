/**
 * Surgical, comment-preserving GitHub Actions YAML Auto-Fixer.
 * Applies safe, deterministic edits (concurrency cancel-in-progress, timeout-minutes,
 * upload-artifact retention-days, overprovisioned lint runner -> ubuntu-slim, setup-* cache)
 * without re-serializing or destroying existing comments and formatting.
 */

import fs from "node:fs";
import { analyzeWorkflowFiles, parseWorkflowYaml } from "../analyzers/yaml.mjs";

const AUTO_FIXABLE_RULES = new Set([
  "missing-concurrency",
  "missing-timeout",
  "overprovisioned-os-runner",
  "artifact-default-retention",
  "setup-without-cache",
]);

/**
 * Computes a clean unified-style diff between two text strings.
 * @param {string} filename
 * @param {string} before
 * @param {string} after
 */
export function buildUnifiedDiff(filename, before, after) {
  if (before === after) return "";
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);

  // Compute LCS-based edit script (files are small workflow YAMLs < 1000 lines)
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ type: " ", line: a[i], aNum: i + 1, bNum: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: "-", line: a[i], aNum: i + 1, bNum: j + 1 });
      i++;
    } else {
      ops.push({ type: "+", line: b[j], aNum: i + 1, bNum: j + 1 });
      j++;
    }
  }
  while (i < m) ops.push({ type: "-", line: a[i], aNum: ++i, bNum: j + 1 });
  while (j < n) ops.push({ type: "+", line: b[j], aNum: i + 1, bNum: ++j });

  // Group into hunks with 2 lines of surrounding context
  const CONTEXT = 2;
  const changedIdxs = [];
  ops.forEach((op, idx) => {
    if (op.type !== " ") changedIdxs.push(idx);
  });
  if (!changedIdxs.length) return "";

  const hunks = [];
  let start = Math.max(0, changedIdxs[0] - CONTEXT);
  let end = Math.min(ops.length - 1, changedIdxs[0] + CONTEXT);
  for (let k = 1; k < changedIdxs.length; k++) {
    const nextStart = Math.max(0, changedIdxs[k] - CONTEXT);
    const nextEnd = Math.min(ops.length - 1, changedIdxs[k] + CONTEXT);
    if (nextStart <= end + 1) {
      end = nextEnd;
    } else {
      hunks.push([start, end]);
      start = nextStart;
      end = nextEnd;
    }
  }
  hunks.push([start, end]);

  const out = [`--- a/${filename}`, `+++ b/${filename}`];
  for (const [hStart, hEnd] of hunks) {
    const slice = ops.slice(hStart, hEnd + 1);
    const aStart = slice[0].aNum;
    const bStart = slice[0].bNum;
    const aCount = slice.filter((x) => x.type !== "+").length;
    const bCount = slice.filter((x) => x.type !== "-").length;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of slice) {
      out.push(`${op.type}${op.line}`);
    }
  }
  return out.join("\n");
}

/**
 * Generates surgical fixes for a single workflow YAML file content.
 * @param {string} content
 * @param {string} filename
 * @param {{ timeoutMinutes?: number, retentionDays?: number }} [opts]
 */
export function fixWorkflowContent(content, filename, opts = {}) {
  const timeoutMinutes = opts.timeoutMinutes ?? 15;
  const retentionDays = opts.retentionDays ?? 7;

  const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const parsed = parseWorkflowYaml(content, filename);
  const analysis = analyzeWorkflowFiles([{ filename, path: filename, content }]);

  const appliedFixes = [];
  const manualFindings = [];

  // Collect edits keyed by 0-based line index
  /** @type {Array<{ type: 'insertAfter' | 'replace', index: number, lines: string[], ruleId: string, desc: string }>} */
  const edits = [];

  for (const finding of analysis.findings) {
    if (!AUTO_FIXABLE_RULES.has(finding.ruleId)) {
      manualFindings.push(finding);
      continue;
    }

    if (finding.ruleId === "missing-concurrency") {
      const insertIdx = Math.max(0, Math.min(lines.length - 1, (parsed.onEndLine || 1) - 1));
      edits.push({
        type: "insertAfter",
        index: insertIdx,
        lines: [
          "",
          "concurrency:",
          "  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}",
          "  cancel-in-progress: true",
        ],
        ruleId: finding.ruleId,
        desc: "Added `concurrency: cancel-in-progress: true`",
      });
      continue;
    }

    if (finding.ruleId === "missing-timeout") {
      const jobLineIdx = finding.line - 1;
      const jobIndent = (lines[jobLineIdx]?.match(/^(\s*)/)?.[1] || "  ").length;
      const propIndent = detectChildIndent(lines, jobLineIdx, jobIndent + 2);
      edits.push({
        type: "insertAfter",
        index: jobLineIdx,
        lines: [`${" ".repeat(propIndent)}timeout-minutes: ${timeoutMinutes}`],
        ruleId: finding.ruleId,
        desc: `Added \`timeout-minutes: ${timeoutMinutes}\` to job \`${finding.jobId}\``,
      });
      continue;
    }

    if (finding.ruleId === "overprovisioned-os-runner") {
      const jobLineIdx = finding.line - 1;
      const jobIndent = (lines[jobLineIdx]?.match(/^(\s*)/)?.[1] || "  ").length;
      let runsOnIdx = -1;
      for (let i = jobLineIdx + 1; i < lines.length; i++) {
        if (/^\s*$/.test(lines[i]) || /^\s*#/.test(lines[i])) continue;
        const ind = lines[i].match(/^(\s*)/)[1].length;
        if (ind <= jobIndent) break;
        if (/^\s*runs-on:\s*\S+/.test(lines[i])) {
          runsOnIdx = i;
          break;
        }
      }
      if (runsOnIdx >= 0) {
        const indStr = lines[runsOnIdx].match(/^(\s*)/)[1];
        edits.push({
          type: "replace",
          index: runsOnIdx,
          lines: [`${indStr}runs-on: ubuntu-slim # switched from expensive runner by gh-actions-audit`],
          ruleId: finding.ruleId,
          desc: `Switched lightweight job \`${finding.jobId}\` to \`runs-on: ubuntu-slim\``,
        });
      } else {
        manualFindings.push(finding);
      }
      continue;
    }

    if (finding.ruleId === "artifact-default-retention") {
      const stepLineIdx = finding.line - 1;
      const patch = insertIntoStepWith(lines, stepLineIdx, `retention-days: ${retentionDays}`);
      if (patch) {
        edits.push({
          ...patch,
          ruleId: finding.ruleId,
          desc: `Added \`retention-days: ${retentionDays}\` to \`upload-artifact\` in \`${finding.jobId}\``,
        });
      } else {
        manualFindings.push(finding);
      }
      continue;
    }

    if (finding.ruleId === "setup-without-cache") {
      const stepLineIdx = finding.line - 1;
      const cacheLine = inferSetupCacheLine(finding.title);
      const patch = cacheLine ? insertIntoStepWith(lines, stepLineIdx, cacheLine) : null;
      if (patch) {
        edits.push({
          ...patch,
          ruleId: finding.ruleId,
          desc: `Enabled \`${cacheLine}\` in \`${finding.jobId}\``,
        });
      } else {
        manualFindings.push(finding);
      }
    }
  }

  // Apply edits in descending index order so line offsets remain exact
  const updatedLines = [...lines];
  edits.sort((a, b) => b.index - a.index);

  for (const edit of edits) {
    if (edit.type === "replace") {
      updatedLines.splice(edit.index, 1, ...edit.lines);
    } else {
      updatedLines.splice(edit.index + 1, 0, ...edit.lines);
    }
    appliedFixes.push({ ruleId: edit.ruleId, description: edit.desc });
  }

  // Reverse appliedFixes to display in top-down file order
  appliedFixes.reverse();

  const updatedContent = updatedLines.join(lineEnding);
  const diff = buildUnifiedDiff(filename, content, updatedContent);

  return {
    filename,
    changed: updatedContent !== content,
    originalContent: content,
    updatedContent,
    diff,
    appliedFixes,
    manualFindings,
  };
}

function detectChildIndent(lines, parentIdx, fallback) {
  const parentIndent = (lines[parentIdx]?.match(/^(\s*)/)?.[1] || "").length;
  for (let i = parentIdx + 1; i < lines.length; i++) {
    if (/^\s*$/.test(lines[i]) || /^\s*#/.test(lines[i])) continue;
    const ind = lines[i].match(/^(\s*)/)[1].length;
    if (ind > parentIndent) return ind;
    break;
  }
  return fallback;
}

function inferSetupCacheLine(title) {
  if (title.includes("setup-node")) return "cache: 'npm'";
  if (title.includes("setup-python")) return "cache: 'pip'";
  if (title.includes("setup-java")) return "cache: 'gradle'";
  if (title.includes("setup-go")) return "cache: true";
  return null;
}

/**
 * Finds the `with:` block for a step starting at `stepLineIdx`, or inserts a new `with:` block
 * right after the step's `uses:` line.
 */
function insertIntoStepWith(lines, stepLineIdx, kvLine) {
  if (stepLineIdx < 0 || stepLineIdx >= lines.length) return null;
  const dashLine = lines[stepLineIdx];
  const stepIndent = (dashLine.match(/^(\s*)/)?.[1] || "").length;
  // Determine property indent inside this list item (`- uses:` -> stepIndent + 2)
  const propIndent = stepIndent + 2;

  let usesIdx = /uses:\s*/.test(dashLine) ? stepLineIdx : -1;
  let withIdx = -1;

  for (let i = stepLineIdx + 1; i < lines.length; i++) {
    if (/^\s*$/.test(lines[i]) || /^\s*#/.test(lines[i])) continue;
    const ind = lines[i].match(/^(\s*)/)[1].length;
    const trimmed = lines[i].trim();
    if (ind < propIndent || (ind === stepIndent && trimmed.startsWith("-"))) break;
    if (ind === propIndent && /^uses:\s*/.test(trimmed)) usesIdx = i;
    if (ind === propIndent && /^with:\s*$/.test(trimmed)) {
      withIdx = i;
      break;
    }
  }

  if (withIdx >= 0) {
    const childIndent = detectChildIndent(lines, withIdx, propIndent + 2);
    return {
      type: "insertAfter",
      index: withIdx,
      lines: [`${" ".repeat(childIndent)}${kvLine}`],
    };
  }

  if (usesIdx >= 0) {
    return {
      type: "insertAfter",
      index: usesIdx,
      lines: [`${" ".repeat(propIndent)}with:`, `${" ".repeat(propIndent + 2)}${kvLine}`],
    };
  }

  return null;
}

/**
 * Runs auto-fix across an array of workflow files (optionally writing changes to disk).
 * @param {Array<{ filename: string, path: string, content: string }>} files
 * @param {{ apply?: boolean, timeoutMinutes?: number, retentionDays?: number }} [opts]
 */
export function runFixWorkflows(files, opts = {}) {
  const apply = Boolean(opts.apply);
  const results = files.map((f) => {
    const fixed = fixWorkflowContent(f.content, f.filename, opts);
    if (apply && fixed.changed && f.path) {
      fs.writeFileSync(f.path, fixed.updatedContent, "utf8");
    }
    return {
      ...fixed,
      path: f.path,
      written: apply && fixed.changed,
    };
  });

  const totalApplied = results.reduce((s, r) => s + r.appliedFixes.length, 0);
  const totalManual = results.reduce((s, r) => s + r.manualFindings.length, 0);
  const filesChanged = results.filter((r) => r.changed).length;

  return {
    applied: apply,
    scannedFiles: files.length,
    filesChanged,
    totalApplied,
    totalManual,
    files: results,
  };
}
