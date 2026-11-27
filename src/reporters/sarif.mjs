/**
 * SARIF 2.1.0 Reporter for GitHub Code Scanning integration.
 * Upload output directly via `github/codeql-action/upload-sarif@v3`.
 */

const SEVERITY_TO_SARIF_LEVEL = {
  high: "error",
  medium: "warning",
  low: "note",
};

/**
 * Renders workflow YAML static findings as a valid SARIF 2.1.0 JSON string.
 * @param {{ findings: any[] }} yamlAnalysis
 * @param {{ version?: string }} [meta]
 */
export function renderSarifReport(yamlAnalysis, meta = {}) {
  const findings = yamlAnalysis?.findings || [];
  const rulesMap = new Map();

  for (const f of findings) {
    if (!rulesMap.has(f.ruleId)) {
      rulesMap.set(f.ruleId, {
        id: f.ruleId,
        name: f.ruleId,
        shortDescription: { text: f.title.replace(/`/g, "") },
        fullDescription: { text: f.detail.replace(/`/g, "") },
        defaultConfiguration: {
          level: SEVERITY_TO_SARIF_LEVEL[f.severity] || "warning",
        },
        properties: {
          tags: ["github-actions", "finops", "performance", "ci-cd"],
        },
      });
    }
  }

  const results = findings.map((f) => {
    const uri = f.file.includes(".github/workflows") ? f.file : `.github/workflows/${f.file}`;
    return {
      ruleId: f.ruleId,
      level: SEVERITY_TO_SARIF_LEVEL[f.severity] || "warning",
      message: {
        text: `${f.title.replace(/`/g, "")} — ${f.detail.replace(/`/g, "")}`,
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri },
            region: { startLine: Math.max(1, Number(f.line) || 1) },
          },
        },
      ],
    };
  });

  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "gh-actions-audit",
            version: meta.version || "1.0.0",
            informationUri: "https://github.com/roylaurent/gh-actions-audit",
            rules: [...rulesMap.values()],
          },
        },
        results,
      },
    ],
  };

  return JSON.stringify(sarif, null, 2) + "\n";
}
