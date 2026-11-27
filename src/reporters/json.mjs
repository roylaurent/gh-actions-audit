/**
 * Machine-readable JSON reporter.
 */

export function renderJsonReport(report) {
  return JSON.stringify(report, null, 2) + "\n";
}
