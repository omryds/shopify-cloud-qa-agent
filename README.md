# Shopify Cloud QA Agent

**100% Cloud-Native, Zero-Cost Autonomous QA & Patching Pipeline for Shopify Plus & Technical SEO Agencies**

Runs entirely on GitHub-hosted `ubuntu-latest` cloud runners—requiring **zero developer workstation uptime**, **zero paid middleware**, and **zero third-party `npm` dependencies** (pure Node.js 20+ ESM using native `fetch`).

---

## End-to-End Cloud Architecture

```mermaid
flowchart LR
    A["ClickUp Task / Webhook"] -->|"repository_dispatch / workflow_dispatch"| B["GitHub Actions Cloud Runner (ubuntu-latest)"]
    B --> C["Cloud QA Agent (cloud-qa-agent.mjs)"]
    C --> D["Automated QA Gate (verify-schema.mjs)"]
    D -->|"Exit 0 (PASS)"| E["GitHub PR (fix/clickup-id)"]
    D -->|"Exit 1 (FAIL)"| X["Rollback & Block PR"]
    E -->|"ClickUp REST API"| A
    E -->|"Human Approval (Merge)"| F["Shopify Staging Theme (GitHub Sync)"]
```

1. **ClickUp Trigger (`ClickUp Webhook` / Manual Dispatch):** Moving a ClickUp ticket to QA/Automation fires a `repository_dispatch` (`clickup_task_updated`) event—or engineers trigger `workflow_dispatch` directly in GitHub Actions with `clickup_task_id` and `issue_summary`.
2. **GitHub Actions Cloud Runner (`ubuntu-latest`):** Boots an ephemeral Linux container in seconds on GitHub Actions' free tier while local machines remain completely powered off.
3. **Autonomous Patching (`scripts/cloud-qa-agent.mjs`):** Enriches context from the ClickUp API (when `CLICKUP_API_TOKEN` is configured) and patches `snippets/product-structured-data.liquid` via Gemini (`GEMINI_API_KEY`) or the built-in deterministic Dawn Liquid JSON-LD fixer.
4. **Hard Automated QA Gate (`scripts/verify-schema.mjs`):** Simulates Shopify Liquid rendering against a multi-variant product fixture (active non-default variant, cent formatting, `InStock` + `OutOfStock` variants, `?variant=` canonical URLs). Any syntax or Schema.org violation exits with code `1`, automatically rolling back changes and blocking PR creation.
5. **Isolated GitHub Pull Request (`fix/clickup-<task_id>`):** Commits only verified Liquid changes to an isolated branch, opens a PR via `gh pr create` with a full variant verification matrix, and posts the PR link + `QA PASS` report back to the ClickUp task comment thread.
6. **Human Governance -> Shopify Staging:** No code ever auto-merges to `main` or touches live production storefronts. Once a lead engineer approves and merges the PR into the staging branch, the official **Shopify GitHub Integration** automatically syncs the verified snippet to the **Shopify Staging Theme**.

---

## Repository Structure

| Path | Responsibility |
| :--- | :--- |
| `snippets/product-structured-data.liquid` | Realistic Shopify Dawn JSON-LD snippet (intentionally seeded with multi-variant price/SKU/availability defects for baseline testing). |
| `scripts/cloud-qa-agent.mjs` | Cloud worker: ClickUp task reader/commenter, Gemini / deterministic Liquid patcher, rollback guard, and JSON report generator. |
| `scripts/verify-schema.mjs` | Zero-dependency Shopify Liquid AST simulator and strict Schema.org `Product` + multi-variant `Offer` validator (`exit 1` on failure). |
| `.github/workflows/clickup-shopify-qa.yml` | Cloud workflow handling `workflow_dispatch` & `repository_dispatch`, PR creation (`gh pr create`), and ClickUp callback. |
| `.env.example` | Environment variable contract (no secrets stored in source control). |

---

## Security & Cost Profile

- **Zero Supply-Chain Risk:** Pure Node.js 20 built-in modules (`node:fs`, `node:path`, `node:child_process`, native `fetch`). No `npm install` step.
- **Secret Isolation:** Credentials (`CLICKUP_API_TOKEN`, `GEMINI_API_KEY`, `GITHUB_TOKEN`) are read exclusively from GitHub Actions Encrypted Secrets / environment variables.
- **Zero Hosting Cost:** Executes in ~5 seconds per ticket within standard GitHub Actions free runner minutes.

---

## Local Verification & Rehearsal

```bash
# 1. Confirm QA Gate catches the seeded multi-variant JSON-LD bug (expected: FAIL, exit code 1)
node scripts/verify-schema.mjs

# 2. Run Cloud QA Agent in offline dry-run mode (patches candidate, runs QA Gate -> PASS, exit code 0)
node scripts/cloud-qa-agent.mjs --dry-run --task-id 86demo001
```

## Triggering in Cloud via ClickUp Automation / Webhook

```bash
curl -X POST \
  -H "Accept: application/vnd.github+json" \
  -H "Authorization: Bearer $GITHUB_PAT" \
  https://api.github.com/repos/<ORG>/<REPO>/dispatches \
  -d '{
    "event_type": "clickup_task_updated",
    "client_payload": {
      "clickup_task_id": "869abc123",
      "issue_summary": "Fix multi-variant Offer SKU, price cents, and OutOfStock schema in Dawn"
    }
  }'
```
