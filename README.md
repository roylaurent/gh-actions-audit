# `gh-actions-audit`

**Zero-infrastructure GitHub Actions FinOps, cache thrashing, queue latency, and YAML auto-fixing suite.**

Run one command locally—as a `gh` CLI extension, via `npx`, or as a scheduled GitHub Action—to get **Datadog/Depot-grade CI observability**, an **interactive single-file HTML FinOps dashboard with a live What-If Savings Simulator**, **org-wide multi-repo leaderboards**, and **comment-preserving YAML auto-fixes**.

- **Zero external infrastructure:** No database, no self-hosted server, no SaaS login. 100% local against GitHub's REST API.
- **Zero runtime dependencies:** Node.js ≥ 18.17 built-ins only—instant startup and clean `gh extension install` with no `npm install`.

---

## 30-Second Quick Start

```bash
# 1. Preview a full terminal audit (zero credentials needed)
node bin/gh-actions-audit.mjs --demo

# 2. Generate a self-contained interactive HTML FinOps dashboard
node bin/gh-actions-audit.mjs --demo --format html --out audit.html

# 3. Preview safe, comment-preserving auto-fixes for your local workflows
node bin/gh-actions-audit.mjs fix-yaml .github/workflows

# 4. Preview an Organization-wide multi-repo FinOps leaderboard
node bin/gh-actions-audit.mjs org --demo
```

Or install as a native GitHub CLI extension once published:
```bash
gh extension install roylaurent/gh-actions-audit
gh actions-audit
```

---

## What It Gives You

### 1. CI Health Score (0–100, Grade `A+` to `F`) & Executive FinOps Report
Scores your CI across 4 weighted pillars (**Billing Efficiency**, **Cache Health**, **Reliability & Speed**, **Workflow Hygiene**), plots a **daily spend sparkline** with anomaly spike detection, measures **runner queue wait times (p50/p95)**, and tracks **artifact storage bloat**.

### 2. Interactive Offline HTML Dashboard (`--format html --out audit.html`)
A single self-contained HTML file (zero external CDNs, dark/light mode, XSS-safe) featuring:
- Animated **CI Health Score ring** & pillar meters
- Interactive **SVG Daily Spend & Anomaly Spike chart**
- Live **What-If Savings Simulator** — toggle individual optimizations on/off and watch your projected monthly bill & annual ROI update in real time
- Visual **10 GB Cache Cap breakdown**, **Step Waterfall**, **Queue Latency**, and **1-click "Copy YAML Fix" / "Copy Markdown Report"** buttons

### 3. Surgical Comment-Preserving YAML Auto-Fixer (`fix-yaml`)
Previews a clean unified diff (dry-run by default) and applies safe fixes with `--apply` **without re-serializing or stripping comments**:
- Inserts `concurrency: { group: ..., cancel-in-progress: true }`
- Adds `timeout-minutes: 15` (customizable via `--timeout`)
- Adds `retention-days: 7` on `actions/upload-artifact` (cuts 90-day storage bloat by ~92%)
- Enables `cache:` on uncached `setup-node` / `setup-python` / `setup-java` steps
- Switches OS-agnostic lint/format/docs jobs from `macos-latest`/`windows-latest` to `ubuntu-slim` (up to 31x cheaper)

### 4. Organization-Wide FinOps Leaderboard (`org <org-name>`)
Scans the top active repositories in a GitHub Organization concurrently and ranks them by monthly spend, annualized savings opportunity, rounding tax, cache thrashing risk, and CI Health Score (outputs in `terminal`, `markdown`, `json`, or `html`).

### 5. Before-vs-After Savings Proof (`compare <before.json> <after.json>`)
Save a baseline (`--json-out before.json`), optimize your workflows, re-run (`--json-out after.json`), and generate a verified **Annualized Savings & Health Score Delta** report ready to paste straight into a PR or engineering review.

### 6. GitHub Code Scanning SARIF Export (`--format sarif`)
Upload workflow YAML cost, cache, and supply-chain findings directly into GitHub's native **Security → Code Scanning** tab (`github/codeql-action/upload-sarif`).

---

## Common Recipes

| Goal | Command |
| :--- | :--- |
| **Audit current git repo (auto repo & auth)** | `gh-actions-audit` |
| **30-day audit + empirical cache hit rate from logs** | `gh-actions-audit --repo owner/repo --days 30 --deep-logs` |
| **Generate interactive HTML dashboard** | `gh-actions-audit --format html --out audit.html` |
| **Org-wide FinOps leaderboard (HTML)** | `gh-actions-audit org my-org --top 20 --format html --out org.html` |
| **Auto-fix local `.github/workflows` (dry-run)** | `gh-actions-audit fix-yaml` |
| **Apply safe YAML fixes to disk** | `gh-actions-audit fix-yaml --apply` |
| **Offline YAML check + SARIF export** | `gh-actions-audit lint-yaml --format sarif --out audit.sarif` |
| **Prove ROI before vs. after optimizations** | `gh-actions-audit compare before.json after.json --format markdown` |
| **Preview/delete stale & write-only caches** | `gh-actions-audit prune-caches --older-than 5 [--apply]` |
| **CI policy guardrails (exits code 2 on fail)** | `gh-actions-audit --fail-on-score-below 75 --fail-on-cache-pct 85` |
| **GitHub Enterprise Server** | `GH_HOST=ghe.company.com gh-actions-audit --repo org/app` |

---

## All 11 Workflow YAML Rules (`lint-yaml` & `fix-yaml`)

| Rule ID | Severity | Auto-Fix | What It Catches |
| :--- | :---: | :---: | :--- |
| `duplicate-push-pr-trigger` | HIGH | Manual | Unfiltered `push` + `pull_request` running CI **2x** on every PR commit |
| `missing-concurrency` | HIGH | Yes | Missing `concurrency: cancel-in-progress: true` on PR/push workflows |
| `volatile-cache-key` | HIGH | Manual | `actions/cache` keys containing `github.sha` / `run_id` (0% hit rate, 10 GB thrashing) |
| `overprovisioned-os-runner` | HIGH | Yes | `macos-latest` / `windows-latest` used for lint, format, or docs jobs |
| `missing-timeout` | MED | Yes | Jobs without `timeout-minutes` (defaults to 360 min / 6 hrs!) |
| `setup-without-cache` | MED | Yes | `setup-node` / `setup-python` / `setup-java` / legacy `setup-go` missing `cache:` |
| `artifact-default-retention` | MED | Yes | `actions/upload-artifact` missing `retention-days` (defaults to 90 days) |
| `docker-no-build-cache` | MED | Manual | `docker/build-push-action` without `cache-from: type=gha` |
| `mutable-branch-action-ref` | MED | Manual | Actions pinned to `@main` or `@master` instead of tag/SHA |
| `missing-restore-keys` | LOW | Manual | `actions/cache` without fallback `restore-keys` |
| `full-git-clone` / `missing-paths-ignore` | LOW | Manual | Unnecessary `fetch-depth: 0` or missing `paths-ignore` for docs edits |

---

## Weekly Scheduled GitHub Action (`action.yml`)

```yaml
name: Weekly Actions FinOps Audit
on:
  schedule:
    - cron: "0 9 * * 1"
  workflow_dispatch:

permissions:
  actions: read
  contents: read
  security-events: write # optional, only if uploading SARIF

jobs:
  audit:
    runs-on: ubuntu-slim
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@v4
      - uses: roylaurent/gh-actions-audit@v1
        id: audit
        with:
          days: "14"
          deep-logs: "true"
          fail-on-score-below: "60"
      - uses: actions/upload-artifact@v4
        with:
          name: actions-finops-dashboard
          path: ${{ steps.audit.outputs.report-html }}
          retention-days: 7
```

---

## Runner Pricing & Authentication

Uses **2026 GitHub-hosted standard runner rates** by default (`ubuntu-slim` `$0.002/m`, `ubuntu-*-arm` `$0.005/m`, `ubuntu-latest` `$0.006/m`, `windows-latest` `$0.010/m`, `macos-latest` `$0.062/m`, `self-hosted` `$0.000/m`). Use `--legacy-rates` for pre-2026 pricing or `--rates custom.json` for custom rates.

Auth resolves automatically in order: `--token` → `GH_TOKEN` / `GITHUB_TOKEN` → `gh auth token`.

## Development & Tests

```bash
node --test test/*.test.mjs
```

## License

MIT
