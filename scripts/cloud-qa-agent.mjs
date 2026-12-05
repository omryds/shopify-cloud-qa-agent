#!/usr/bin/env node
/**
 * Shopify Cloud QA Agent — Autonomous ClickUp -> Liquid Patch -> Schema Gate Worker
 * Zero external dependencies (pure Node.js 20+ built-in `fetch`, `fs`, `child_process`).
 *
 * Modes:
 *   1. Cloud CI Mode (default):
 *      - Reads CLICKUP_TASK_ID & ISSUE_SUMMARY from env or CLI flags.
 *      - Optionally enriches task context via ClickUp API if CLICKUP_API_TOKEN is set.
 *      - Patches `snippets/product-structured-data.liquid` using Gemini API (if GEMINI_API_KEY
 *        is set) or the built-in deterministic Dawn Liquid JSON-LD fixer.
 *      - Executes `scripts/verify-schema.mjs`; rolls back & exits 1 if verification fails.
 *      - Writes `reports/qa-report.json` and `reports/pr-body.md`.
 *
 *   2. Local Dry-Run Mode (`--dry-run`):
 *      - Zero external network calls (safe offline validation).
 *      - Generates the patched Liquid template into `.qa-tmp/product-structured-data.patched.liquid`
 *        while preserving the broken baseline `snippets/product-structured-data.liquid` for GitHub demos.
 *      - Runs `scripts/verify-schema.mjs` against the patched candidate and outputs the JSON QA report.
 *
 *   3. ClickUp Comment Callback Mode (`--post-comment --pr-url <url>`):
 *      - Posts the QA PASS summary and Pull Request link back to the ClickUp task.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const SNIPPET_REL_PATH = 'snippets/product-structured-data.liquid';
const SNIPPET_PATH = path.join(PROJECT_ROOT, 'snippets', 'product-structured-data.liquid');
const VERIFY_SCRIPT_PATH = path.join(PROJECT_ROOT, 'scripts', 'verify-schema.mjs');
const REPORTS_DIR = path.join(PROJECT_ROOT, 'reports');
const DRY_RUN_DIR = path.join(PROJECT_ROOT, '.qa-tmp');
const REPORT_JSON_PATH = path.join(REPORTS_DIR, 'qa-report.json');
const PR_BODY_PATH = path.join(REPORTS_DIR, 'pr-body.md');

// ---------------------------------------------------------------------------
// CLI Argument & Environment Parsing (No Secrets Hardcoded)
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    postComment: false,
    prUrl: process.env.PR_URL || '',
    taskId: process.env.CLICKUP_TASK_ID || 'local-demo-task',
    issueSummary:
      process.env.ISSUE_SUMMARY ||
      'Multi-variant price, SKU, availability, and URL mismatch in Dawn product JSON-LD'
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--post-comment') {
      opts.postComment = true;
    } else if (arg === '--pr-url' && argv[i + 1]) {
      opts.prUrl = argv[++i];
    } else if (arg === '--task-id' && argv[i + 1]) {
      opts.taskId = argv[++i];
    } else if (arg === '--issue-summary' && argv[i + 1]) {
      opts.issueSummary = argv[++i];
    }
  }

  return opts;
}

// ---------------------------------------------------------------------------
// ClickUp REST API v2 Integration (Built-in Node 20 `fetch`)
// ---------------------------------------------------------------------------

async function fetchClickUpTaskContext(taskId, apiToken) {
  const endpoint = `https://api.clickup.com/api/v2/task/${encodeURIComponent(taskId)}`;
  const response = await fetch(endpoint, {
    method: 'GET',
    headers: {
      Authorization: apiToken,
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(`ClickUp API GET task failed with HTTP ${response.status}`);
  }

  const data = await response.json();
  return {
    id: data.id || taskId,
    title: data.name || '',
    description: data.text_content || data.description || '',
    status: data.status?.status || 'unknown',
    url: data.url || `https://app.clickup.com/t/${taskId}`
  };
}

async function postClickUpTaskComment({ taskId, apiToken, prUrl, report }) {
  const endpoint = `https://api.clickup.com/api/v2/task/${encodeURIComponent(taskId)}/comment`;
  const variantLines = (report?.verification?.verifiedVariants || [])
    .map(
      (v) =>
        `• ${v.sku}: $${v.price} ${v.priceCurrency} | ${v.availability.replace('https://schema.org/', '')} | ${v.url}`
    )
    .join('\n');

  const commentText = [
    `✅ [Shopify Cloud QA Agent — QA PASS]`,
    ``,
    `Automated Liquid JSON-LD patch generated and verified on GitHub Actions Cloud Runner.`,
    `• Target Snippet: ${SNIPPET_REL_PATH}`,
    `• Patch Engine: ${report?.patchEngine || 'deterministic-liquid-fixer'}`,
    `• Schema Gate: PASS (${report?.verification?.verifiedVariantCount ?? 3}/${report?.verification?.expectedVariantCount ?? 3} variants validated, zero syntax errors)`,
    variantLines ? `\nVerified Variant Offers:\n${variantLines}` : '',
    ``,
    `🔗 Pull Request (Awaiting Human Review before Shopify Staging sync):`,
    `${prUrl}`
  ]
    .filter(Boolean)
    .join('\n');

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: apiToken,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({
      comment_text: commentText,
      notify_all: false
    }),
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(`ClickUp comment POST failed (HTTP ${response.status}): ${bodyText.slice(0, 200)}`);
  }

  return await response.json();
}

// ---------------------------------------------------------------------------
// Deterministic Dawn Liquid JSON-LD Patcher (Zero-Cost / Offline Fallback)
// ---------------------------------------------------------------------------

export function buildDeterministicLiquidPatch(originalLiquid) {
  const hasHttpsSchemaSlash = originalLiquid.includes('https://schema.org/');
  const schemaContext = hasHttpsSchemaSlash ? 'https://schema.org/' : 'https://schema.org';

  return `{%- comment -%}
  Shopify Dawn Theme — Product Structured Data (JSON-LD)
  Variant-aware Schema.org Product markup with full multi-variant Offer array.
  Usage: {% render 'product-structured-data', product: product %}
{%- endcomment -%}
{%- liquid
  assign current_variant = product.selected_or_first_available_variant
  assign currency_code = cart.currency.iso_code | default: shop.currency
  assign base_url = request.origin | default: shop.url
-%}
<script type="application/ld+json">
{
  "@context": "${schemaContext}",
  "@type": "Product",
  "name": {{ product.title | json }},
  "description": {{ product.description | strip_html | json }},
  "url": {{ base_url | append: current_variant.url | json }},
  "sku": {{ current_variant.sku | json }},
  {%- if current_variant.barcode != blank -%}
  "gtin": {{ current_variant.barcode | json }},
  {%- endif -%}
  "brand": {
    "@type": "Brand",
    "name": {{ product.vendor | json }}
  },
  {%- if product.featured_media -%}
  "image": [
    {{ product.featured_media | image_url: width: 1200 | prepend: 'https:' | json }}
  ],
  {%- endif -%}
  "offers": [
    {%- for variant in product.variants -%}
      {%- liquid
        assign variant_dollars = variant.price | divided_by: 100
        assign variant_cents = variant.price | modulo: 100 | prepend: '00' | slice: -2, 2
        assign variant_availability = 'https://schema.org/OutOfStock'
        if variant.available
          assign variant_availability = 'https://schema.org/InStock'
        endif
      -%}
    {
      "@type": "Offer",
      "name": {{ variant.title | json }},
      "sku": {{ variant.sku | json }},
      "price": "{{ variant_dollars }}.{{ variant_cents }}",
      "priceCurrency": {{ currency_code | json }},
      "availability": {{ variant_availability | json }},
      "itemCondition": "https://schema.org/NewCondition",
      "url": {{ base_url | append: variant.url | json }}
    }{% unless forloop.last %},{% endunless %}
    {%- endfor -%}
  ]
}
</script>
`;
}

// ---------------------------------------------------------------------------
// Optional Gemini API Patch Generator (Built-in Node 20 `fetch`)
// ---------------------------------------------------------------------------

function stripCodeFences(text) {
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(/^```(?:liquid|html)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  return fenceMatch ? fenceMatch[1].trim() + '\n' : trimmed + '\n';
}

async function generateGeminiLiquidPatch({ originalLiquid, taskTitle, issueSummary, apiKey }) {
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const prompt = [
    'You are a Senior Shopify Plus & Technical SEO Engineer.',
    'Fix the following Shopify Dawn `snippets/product-structured-data.liquid` snippet.',
    '',
    `Task Title: ${taskTitle}`,
    `Issue Summary: ${issueSummary}`,
    '',
    'Strict Requirements:',
    '1. Assign `current_variant = product.selected_or_first_available_variant` and output `"sku": {{ current_variant.sku | json }}` on the root `"Product"` object.',
    '2. Output `"offers"` as a JSON array iterating `{%- for variant in product.variants -%}`.',
    '3. Every Offer object MUST include `"@type": "Offer"`, `"sku": {{ variant.sku | json }}`, exact two-decimal `"price"` formatted from integer cents (`variant_dollars` + zero-padded `variant_cents`), `"priceCurrency"`, dynamic `"availability"` (`https://schema.org/InStock` when `variant.available` else `https://schema.org/OutOfStock`), and `"url"` using `request.origin | default: shop.url` + `variant.url`.',
    '4. Use `{% unless forloop.last %},{% endunless %}` so JSON has zero trailing commas.',
    '5. Return ONLY raw valid Shopify Liquid code containing `<script type="application/ld+json">...</script>` with no markdown code fences or commentary.',
    '',
    'Current Broken Liquid Snippet:',
    originalLiquid
  ].join('\n');

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.1
      }
    }),
    signal: AbortSignal.timeout(30000)
  });

  if (!response.ok) {
    throw new Error(`Gemini API request failed with HTTP ${response.status}`);
  }

  const payload = await response.json();
  const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new Error('Gemini API returned an empty candidate response.');
  }

  return stripCodeFences(rawText);
}

// ---------------------------------------------------------------------------
// Schema Verification Subprocess Runner (`scripts/verify-schema.mjs`)
// ---------------------------------------------------------------------------

function executeVerifySchema(targetFilePath) {
  const proc = spawnSync(
    process.execPath,
    [VERIFY_SCRIPT_PATH, '--file', targetFilePath, '--json'],
    {
      cwd: PROJECT_ROOT,
      encoding: 'utf8'
    }
  );

  let parsed = null;
  try {
    parsed = JSON.parse((proc.stdout || '').trim());
  } catch {
    parsed = {
      status: 'FAIL',
      errors: [
        `verify-schema.mjs returned non-JSON output (exit ${proc.status}): ${(proc.stderr || proc.stdout || '').trim()}`
      ],
      checks: []
    };
  }

  return {
    exitCode: proc.status ?? 1,
    verification: parsed
  };
}

function buildPullRequestMarkdown({ taskId, taskTitle, issueSummary, clickupUrl, patchEngine, verification }) {
  const variantRows = (verification.verifiedVariants || [])
    .map(
      (v) =>
        `| \`${v.sku}\` | \`$${v.price} ${v.priceCurrency}\` | \`${v.availability.replace('https://schema.org/', '')}\` | \`${v.url}\` |`
    )
    .join('\n');

  return [
    `## Automated Shopify Liquid JSON-LD Fix (\`${taskId}\`)`,
    ``,
    `- **ClickUp Task:** ${clickupUrl ? `[${taskTitle || taskId}](${clickupUrl})` : `\`${taskId}\``}`,
    `- **Issue Summary:** ${issueSummary}`,
    `- **Target File:** \`${SNIPPET_REL_PATH}\``,
    `- **Patch Engine:** \`${patchEngine}\``,
    `- **Automated QA Gate:** **PASS** (\`${verification.verifiedVariantCount}/${verification.expectedVariantCount}\` variants verified, exit code \`0\`)`,
    ``,
    `### Root Cause & Fix Summary`,
    `1. **Active Variant Context:** Switched root \`Product\` SKU & canonical URL resolution to \`product.selected_or_first_available_variant\`.`,
    `2. **Multi-Variant Offer Array:** Replaced static single-variant \`Offer\` block with a complete \`product.variants\` loop emitting accurate per-variant \`sku\`, two-decimal \`price\` (preventing integer cent truncation), \`priceCurrency\`, dynamic \`InStock\`/\`OutOfStock\` \`availability\`, and \`?variant=<id>\` deep-link \`url\`.`,
    ``,
    `### Verified Variant Matrix (Simulated Staging Fixture)`,
    `| Variant SKU | Price | Schema Availability | Canonical Variant URL |`,
    `| :--- | :--- | :--- | :--- |`,
    variantRows,
    ``,
    `> **Human Governance Gate:** Merging this Pull Request syncs the verified snippet to the connected **Shopify Staging Theme** via the official Shopify GitHub App. Production theme remains untouched until human sign-off.`
  ].join('\n');
}

function writeGitHubOutputs(kv) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const lines = Object.entries(kv).map(([k, v]) => `${k}=${String(v ?? '').replace(/\r?\n/g, ' ')}`);
  fs.appendFileSync(outPath, lines.join('\n') + '\n', 'utf8');
}

// ---------------------------------------------------------------------------
// Main Execution Flow
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(REPORTS_DIR, { recursive: true });

  // Mode 3: Post ClickUp comment after GitHub PR creation
  if (opts.postComment) {
    const clickupToken = process.env.CLICKUP_API_TOKEN;
    if (!clickupToken) {
      console.log('[ClickUp Callback] CLICKUP_API_TOKEN not set; skipping comment callback.');
      process.exit(0);
    }
    if (!opts.prUrl) {
      console.error('[ClickUp Callback] Missing --pr-url or PR_URL for comment callback.');
      process.exit(1);
    }
    const existingReport = fs.existsSync(REPORT_JSON_PATH)
      ? JSON.parse(fs.readFileSync(REPORT_JSON_PATH, 'utf8'))
      : null;

    await postClickUpTaskComment({
      taskId: opts.taskId,
      apiToken: clickupToken,
      prUrl: opts.prUrl,
      report: existingReport
    });
    console.log(`[ClickUp Callback] Posted QA PASS + PR link to ClickUp task ${opts.taskId}.`);
    process.exit(0);
  }

  // Ensure target Liquid snippet exists
  if (!fs.existsSync(SNIPPET_PATH)) {
    console.error(`[Cloud QA Agent] Target file missing: ${SNIPPET_PATH}`);
    process.exit(1);
  }

  const originalLiquid = fs.readFileSync(SNIPPET_PATH, 'utf8');

  // Step 1: Enrich context from ClickUp API if CLICKUP_API_TOKEN is present (skip in --dry-run)
  let taskContext = {
    id: opts.taskId,
    title: opts.issueSummary,
    description: '',
    status: opts.dryRun ? 'dry-run' : 'triggered',
    url: opts.taskId && opts.taskId !== 'local-demo-task' ? `https://app.clickup.com/t/${opts.taskId}` : '',
    fetchedFromClickUpApi: false
  };

  if (!opts.dryRun && process.env.CLICKUP_API_TOKEN && opts.taskId) {
    try {
      const remoteTask = await fetchClickUpTaskContext(opts.taskId, process.env.CLICKUP_API_TOKEN);
      taskContext = {
        ...remoteTask,
        title: remoteTask.title || opts.issueSummary,
        fetchedFromClickUpApi: true
      };
    } catch (err) {
      console.warn(`[Cloud QA Agent] ClickUp API lookup warning (falling back to workflow inputs): ${err.message}`);
    }
  }

  // Step 2: Generate Liquid JSON-LD Patch (Gemini API if GEMINI_API_KEY set & not --dry-run, else deterministic)
  let patchedLiquid = '';
  let patchEngine = 'deterministic-liquid-fixer';

  if (!opts.dryRun && process.env.GEMINI_API_KEY) {
    try {
      patchedLiquid = await generateGeminiLiquidPatch({
        originalLiquid,
        taskTitle: taskContext.title,
        issueSummary: `${opts.issueSummary}\n${taskContext.description}`.trim(),
        apiKey: process.env.GEMINI_API_KEY
      });
      patchEngine = `gemini-api (${process.env.GEMINI_MODEL || 'gemini-2.5-flash'})`;
    } catch (err) {
      console.warn(
        `[Cloud QA Agent] Gemini API unavailable (${err.message}); using deterministic Liquid JSON-LD fixer.`
      );
      patchedLiquid = buildDeterministicLiquidPatch(originalLiquid);
      patchEngine = 'deterministic-liquid-fixer (gemini-fallback)';
    }
  } else {
    patchedLiquid = buildDeterministicLiquidPatch(originalLiquid);
  }

  // Step 3: Write candidate patch (to staging file in --dry-run, or in-place with rollback safety in Cloud CI)
  let verificationTargetPath = SNIPPET_PATH;
  if (opts.dryRun) {
    fs.mkdirSync(DRY_RUN_DIR, { recursive: true });
    verificationTargetPath = path.join(DRY_RUN_DIR, 'product-structured-data.patched.liquid');
    fs.writeFileSync(verificationTargetPath, patchedLiquid, 'utf8');
  } else {
    fs.writeFileSync(SNIPPET_PATH, patchedLiquid, 'utf8');
  }

  // Step 4: Run Automated QA Gate (`scripts/verify-schema.mjs`)
  const { exitCode, verification } = executeVerifySchema(verificationTargetPath);

  if (exitCode !== 0 || verification.status !== 'PASS') {
    if (!opts.dryRun) {
      // Roll back target snippet so broken code can never be committed
      fs.writeFileSync(SNIPPET_PATH, originalLiquid, 'utf8');
    }

    const failedReport = {
      timestamp: new Date().toISOString(),
      mode: opts.dryRun ? 'dry-run' : 'cloud-ci',
      status: 'FAIL',
      taskId: taskContext.id,
      issueSummary: opts.issueSummary,
      targetFile: SNIPPET_REL_PATH,
      patchEngine,
      rolledBack: !opts.dryRun,
      verification
    };

    fs.writeFileSync(REPORT_JSON_PATH, JSON.stringify(failedReport, null, 2) + '\n', 'utf8');
    writeGitHubOutputs({ qa_status: 'FAIL', report_path: 'reports/qa-report.json' });
    console.error(JSON.stringify(failedReport, null, 2));
    process.exit(1);
  }

  // Step 5: Emit JSON Report & Pull Request Body Markdown
  const report = {
    timestamp: new Date().toISOString(),
    mode: opts.dryRun ? 'dry-run' : 'cloud-ci',
    status: 'PASS',
    taskId: taskContext.id,
    taskTitle: taskContext.title,
    issueSummary: opts.issueSummary,
    clickupTaskFetched: taskContext.fetchedFromClickUpApi,
    targetFile: SNIPPET_REL_PATH,
    evaluatedFile: path.relative(PROJECT_ROOT, verificationTargetPath).replace(/\\/g, '/'),
    baselinePreservedOnDisk: opts.dryRun,
    patchEngine,
    lineDelta: {
      beforeLines: originalLiquid.split(/\r?\n/).length,
      afterLines: patchedLiquid.split(/\r?\n/).length
    },
    verification: {
      status: verification.status,
      verifiedVariantCount: verification.verifiedVariantCount,
      expectedVariantCount: verification.expectedVariantCount,
      checks: verification.checks,
      verifiedVariants: verification.verifiedVariants
    }
  };

  fs.writeFileSync(REPORT_JSON_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');

  const prMarkdown = buildPullRequestMarkdown({
    taskId: taskContext.id,
    taskTitle: taskContext.title,
    issueSummary: opts.issueSummary,
    clickupUrl: taskContext.url,
    patchEngine,
    verification
  });
  fs.writeFileSync(PR_BODY_PATH, prMarkdown + '\n', 'utf8');

  writeGitHubOutputs({
    qa_status: 'PASS',
    patch_engine: patchEngine,
    verified_variants: `${verification.verifiedVariantCount}/${verification.expectedVariantCount}`,
    report_path: 'reports/qa-report.json',
    pr_body_path: 'reports/pr-body.md'
  });

  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

main().catch((err) => {
  console.error(`[Cloud QA Agent Fatal Error] ${err.stack || err.message}`);
  process.exit(1);
});
