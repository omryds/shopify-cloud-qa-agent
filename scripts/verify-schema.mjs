#!/usr/bin/env node
/**
 * Shopify Cloud QA Gate — Liquid JSON-LD Simulator & Schema.org Validator
 * Zero external dependencies (pure Node.js 20+ ESM).
 *
 * Simulates Shopify Dawn Liquid rendering against a multi-variant product fixture
 * (in-stock, selected non-default variant, and out-of-stock variant) and blocks
 * Pull Request creation (exit code 1) if any syntax or Schema.org rule fails.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_SNIPPET_PATH = path.join(PROJECT_ROOT, 'snippets', 'product-structured-data.liquid');

// ---------------------------------------------------------------------------
// Realistic Multi-Variant Shopify Staging Fixture
// ---------------------------------------------------------------------------
export function createShopifyFixture() {
  const variants = [
    {
      id: 44001001,
      title: 'Small / Charcoal',
      sku: 'MWO-CHR-S',
      barcode: '8690001000011',
      price: 12995, // $129.95 (in stock)
      compare_at_price: 15900,
      available: true,
      inventory_quantity: 14,
      url: '/products/merino-wool-performance-overshirt?variant=44001001'
    },
    {
      id: 44001002,
      title: 'Medium / Charcoal',
      sku: 'MWO-CHR-M',
      barcode: '8690001000028',
      price: 13995, // $139.95 (selected active variant, distinct price & SKU)
      compare_at_price: 15900,
      available: true,
      inventory_quantity: 6,
      url: '/products/merino-wool-performance-overshirt?variant=44001002'
    },
    {
      id: 44001003,
      title: 'X-Large / Obsidian',
      sku: 'MWO-OBS-XL',
      barcode: '8690001000035',
      price: 14900, // $149.00 (out of stock, .00 cents edge case)
      compare_at_price: 16900,
      available: false,
      inventory_quantity: 0,
      url: '/products/merino-wool-performance-overshirt?variant=44001003'
    }
  ];

  return {
    shop: {
      name: 'Nordic Atelier Staging',
      url: 'https://staging-demo.myshopify.com',
      currency: 'USD'
    },
    request: {
      origin: 'https://staging-demo.myshopify.com',
      host: 'staging-demo.myshopify.com',
      path: '/products/merino-wool-performance-overshirt'
    },
    cart: {
      currency: {
        iso_code: 'USD',
        symbol: '$'
      }
    },
    product: {
      id: 88005501,
      title: 'Merino Wool Performance Overshirt',
      handle: 'merino-wool-performance-overshirt',
      description: '<p>Temperature-regulating Italian merino overshirt tailored for all-season travel.</p>',
      vendor: 'Nordic Atelier',
      type: 'Outerwear',
      url: '/products/merino-wool-performance-overshirt',
      available: true,
      price: 12995,
      price_min: 12995,
      price_max: 14900,
      featured_media: {
        id: 31001,
        media_type: 'image',
        src: '//staging-demo.myshopify.com/cdn/shop/files/merino-overshirt.jpg',
        alt: 'Merino Wool Performance Overshirt'
      },
      featured_image: '//staging-demo.myshopify.com/cdn/shop/files/merino-overshirt.jpg',
      variants,
      selected_variant: variants[1],
      selected_or_first_available_variant: variants[1] // Variant #2 selected via ?variant=44001002
    }
  };
}

// ---------------------------------------------------------------------------
// Zero-Dependency Shopify Liquid Tokenizer, AST Parser & Evaluator
// ---------------------------------------------------------------------------

function findClosingDelimiter(source, startIndex, closeSeq) {
  let quote = null;
  for (let i = startIndex; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (source.startsWith(closeSeq, i)) {
      return i;
    }
  }
  return -1;
}

function tokenizeLiquid(source) {
  const rawTokens = [];
  const syntaxErrors = [];
  let cursor = 0;

  while (cursor < source.length) {
    const nextOut = source.indexOf('{{', cursor);
    const nextTag = source.indexOf('{%', cursor);

    let nextIdx = -1;
    let kind = null;
    if (nextOut !== -1 && (nextTag === -1 || nextOut < nextTag)) {
      nextIdx = nextOut;
      kind = 'output';
    } else if (nextTag !== -1) {
      nextIdx = nextTag;
      kind = 'tag';
    }

    if (nextIdx === -1) {
      rawTokens.push({ type: 'text', value: source.slice(cursor) });
      break;
    }

    if (nextIdx > cursor) {
      rawTokens.push({ type: 'text', value: source.slice(cursor, nextIdx) });
    }

    const closeSeq = kind === 'output' ? '}}' : '%}';
    const closeIdx = findClosingDelimiter(source, nextIdx + 2, closeSeq);
    if (closeIdx === -1) {
      const line = source.slice(0, nextIdx).split('\n').length;
      syntaxErrors.push(`Unclosed Liquid ${kind === 'output' ? '{{' : '{%'} delimiter at line ${line}.`);
      break;
    }

    let inner = source.slice(nextIdx + 2, closeIdx);
    let trimLeft = false;
    let trimRight = false;

    if (inner.startsWith('-')) {
      trimLeft = true;
      inner = inner.slice(1);
    }
    if (inner.endsWith('-')) {
      trimRight = true;
      inner = inner.slice(0, -1);
    }

    const line = source.slice(0, nextIdx).split('\n').length;
    rawTokens.push({
      type: kind,
      content: inner.trim(),
      trimLeft,
      trimRight,
      line
    });

    cursor = closeIdx + 2;
  }

  // Apply {%- -%} and {{- -}} whitespace control on adjacent text tokens
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i];
    if (tok.type === 'text') continue;
    if (tok.trimLeft && i > 0 && rawTokens[i - 1].type === 'text') {
      rawTokens[i - 1].value = rawTokens[i - 1].value.replace(/[ \t\r\n]+$/, '');
    }
    if (tok.trimRight && i + 1 < rawTokens.length && rawTokens[i + 1].type === 'text') {
      rawTokens[i + 1].value = rawTokens[i + 1].value.replace(/^[ \t\r\n]+/, '');
    }
  }

  // Expand {% comment %}...{% endcomment %} and {% liquid ... %} blocks
  const expanded = [];
  let inCommentBlock = false;
  let commentStartLine = 0;

  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i];
    if (inCommentBlock) {
      if (tok.type === 'tag' && /^endcomment\b/i.test(tok.content)) {
        inCommentBlock = false;
      }
      continue;
    }

    if (tok.type === 'tag' && /^comment\b/i.test(tok.content)) {
      inCommentBlock = true;
      commentStartLine = tok.line;
      continue;
    }

    if (tok.type === 'tag' && /^liquid\b/i.test(tok.content)) {
      const body = tok.content.replace(/^liquid\b/i, '');
      const lines = body.split(/\r?\n/);
      let inInlineComment = false;
      for (let offset = 0; offset < lines.length; offset++) {
        const stmt = lines[offset].trim();
        if (!stmt || stmt.startsWith('#')) continue;
        if (/^comment\b/i.test(stmt)) {
          inInlineComment = true;
          continue;
        }
        if (/^endcomment\b/i.test(stmt)) {
          inInlineComment = false;
          continue;
        }
        if (inInlineComment) continue;
        if (/^echo\s+/i.test(stmt)) {
          expanded.push({
            type: 'output',
            content: stmt.replace(/^echo\s+/i, '').trim(),
            line: tok.line + offset
          });
        } else {
          expanded.push({
            type: 'tag',
            content: stmt,
            line: tok.line + offset
          });
        }
      }
      continue;
    }

    expanded.push(tok);
  }

  if (inCommentBlock) {
    syntaxErrors.push(`Unclosed {% comment %} block opened at line ${commentStartLine}.`);
  }

  return { tokens: expanded, syntaxErrors };
}

function parseLiquidAST(tokens) {
  const syntaxErrors = [];
  const root = { type: 'root', children: [] };
  const stack = [{ node: root, target: root.children }];

  const currentTarget = () => stack[stack.length - 1].target;

  for (const tok of tokens) {
    if (tok.type === 'text') {
      if (tok.value.length > 0) {
        currentTarget().push({ type: 'text', value: tok.value });
      }
      continue;
    }

    if (tok.type === 'output') {
      if (!tok.content) {
        syntaxErrors.push(`Empty Liquid output tag {{ }} at line ${tok.line}.`);
        continue;
      }
      currentTarget().push({ type: 'output', expr: tok.content, line: tok.line });
      continue;
    }

    // Logic tag
    const match = tok.content.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*([\s\S]*)$/);
    if (!match) {
      syntaxErrors.push(`Malformed Liquid tag "{% ${tok.content} %}" at line ${tok.line}.`);
      continue;
    }

    const keyword = match[1].toLowerCase();
    const rest = match[2].trim();

    switch (keyword) {
      case 'assign': {
        const eqIdx = rest.indexOf('=');
        if (eqIdx === -1) {
          syntaxErrors.push(`Invalid assign syntax "{% ${tok.content} %}" at line ${tok.line}.`);
          break;
        }
        const varName = rest.slice(0, eqIdx).trim();
        const expr = rest.slice(eqIdx + 1).trim();
        if (!varName || !expr) {
          syntaxErrors.push(`Incomplete assign statement at line ${tok.line}.`);
          break;
        }
        currentTarget().push({ type: 'assign', varName, expr, line: tok.line });
        break;
      }

      case 'capture': {
        if (!rest) {
          syntaxErrors.push(`Missing variable name in {% capture %} at line ${tok.line}.`);
          break;
        }
        const node = { type: 'capture', varName: rest, children: [], line: tok.line };
        currentTarget().push(node);
        stack.push({ node, target: node.children, openKeyword: 'capture' });
        break;
      }

      case 'endcapture': {
        const top = stack[stack.length - 1];
        if (top.openKeyword !== 'capture') {
          syntaxErrors.push(`Unexpected {% endcapture %} at line ${tok.line}.`);
        } else {
          stack.pop();
        }
        break;
      }

      case 'if': {
        const branch = { condition: rest, children: [] };
        const node = { type: 'if', branches: [branch], elseChildren: null, line: tok.line };
        currentTarget().push(node);
        stack.push({ node, target: branch.children, openKeyword: 'if' });
        break;
      }

      case 'elsif': {
        const top = stack[stack.length - 1];
        if (top.openKeyword !== 'if') {
          syntaxErrors.push(`Unexpected {% elsif %} outside {% if %} at line ${tok.line}.`);
          break;
        }
        const branch = { condition: rest, children: [] };
        top.node.branches.push(branch);
        top.target = branch.children;
        break;
      }

      case 'else': {
        const top = stack[stack.length - 1];
        if (top.openKeyword !== 'if' && top.openKeyword !== 'unless') {
          syntaxErrors.push(`Unexpected {% else %} at line ${tok.line}.`);
          break;
        }
        top.node.elseChildren = [];
        top.target = top.node.elseChildren;
        break;
      }

      case 'endif': {
        const top = stack[stack.length - 1];
        if (top.openKeyword !== 'if') {
          syntaxErrors.push(`Unexpected {% endif %} at line ${tok.line}.`);
        } else {
          stack.pop();
        }
        break;
      }

      case 'unless': {
        const node = { type: 'unless', condition: rest, children: [], elseChildren: null, line: tok.line };
        currentTarget().push(node);
        stack.push({ node, target: node.children, openKeyword: 'unless' });
        break;
      }

      case 'endunless': {
        const top = stack[stack.length - 1];
        if (top.openKeyword !== 'unless') {
          syntaxErrors.push(`Unexpected {% endunless %} at line ${tok.line}.`);
        } else {
          stack.pop();
        }
        break;
      }

      case 'for': {
        const forMatch = rest.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s+in\s+([\s\S]+)$/);
        if (!forMatch) {
          syntaxErrors.push(`Invalid {% for %} syntax "{% ${tok.content} %}" at line ${tok.line}.`);
          break;
        }
        const node = {
          type: 'for',
          itemVar: forMatch[1],
          collectionExpr: forMatch[2].trim(),
          children: [],
          line: tok.line
        };
        currentTarget().push(node);
        stack.push({ node, target: node.children, openKeyword: 'for' });
        break;
      }

      case 'endfor': {
        const top = stack[stack.length - 1];
        if (top.openKeyword !== 'for') {
          syntaxErrors.push(`Unexpected {% endfor %} at line ${tok.line}.`);
        } else {
          stack.pop();
        }
        break;
      }

      default:
        syntaxErrors.push(`Unsupported or invalid Liquid tag "{% ${keyword} %}" at line ${tok.line}.`);
        break;
    }
  }

  while (stack.length > 1) {
    const unclosed = stack.pop();
    syntaxErrors.push(
      `Unclosed {% ${unclosed.openKeyword} %} block opened at line ${unclosed.node.line}.`
    );
  }

  return { ast: root, syntaxErrors };
}

function splitOutsideQuotes(input, delimiter) {
  const parts = [];
  let quote = null;
  let start = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (input.startsWith(delimiter, i)) {
      parts.push(input.slice(start, i));
      i += delimiter.length - 1;
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

const BLANK_SENTINEL = Symbol('liquid.blank');

function isBlankValue(val) {
  if (val === null || val === undefined || val === false) return true;
  if (typeof val === 'string') return val.trim().length === 0;
  if (Array.isArray(val)) return val.length === 0;
  if (typeof val === 'object') return Object.keys(val).length === 0;
  return false;
}

function isLiquidTruthy(val) {
  return val !== false && val !== null && val !== undefined && val !== BLANK_SENTINEL;
}

function evalAtom(exprRaw, scope) {
  const expr = exprRaw.trim();
  if (!expr) return undefined;

  if (
    (expr.startsWith("'") && expr.endsWith("'")) ||
    (expr.startsWith('"') && expr.endsWith('"'))
  ) {
    return expr.slice(1, -1).replace(/\\(['"\\])/g, '$1');
  }

  if (expr === 'true') return true;
  if (expr === 'false') return false;
  if (expr === 'nil' || expr === 'null') return null;
  if (expr === 'blank' || expr === 'empty') return BLANK_SENTINEL;

  if (/^-?\d+(\.\d+)?$/.test(expr)) {
    return Number(expr);
  }

  // Dot / bracket path lookup
  const normalized = expr.replace(/\[(\d+)\]/g, '.$1');
  const segments = normalized.split('.');
  let current = scope;

  for (let i = 0; i < segments.length; i++) {
    if (current === null || current === undefined) return undefined;
    const key = segments[i];
    if (Array.isArray(current)) {
      if (key === 'first') {
        current = current[0];
        continue;
      }
      if (key === 'last') {
        current = current[current.length - 1];
        continue;
      }
      if (key === 'size') {
        current = current.length;
        continue;
      }
      if (/^\d+$/.test(key)) {
        current = current[Number(key)];
        continue;
      }
    }
    if (typeof current === 'string' && key === 'size') {
      current = current.length;
      continue;
    }
    current = current[key];
  }

  return current;
}

function parseFilterArgs(argsStr, scope) {
  const rawArgs = splitOutsideQuotes(argsStr, ',').map((s) => s.trim()).filter(Boolean);
  const positional = [];
  const rawPositional = [];
  const named = {};

  for (const raw of rawArgs) {
    const colonIdx = raw.indexOf(':');
    const firstChar = raw[0];
    if (colonIdx !== -1 && firstChar !== '"' && firstChar !== "'") {
      const k = raw.slice(0, colonIdx).trim();
      const vRaw = raw.slice(colonIdx + 1).trim();
      named[k] = evalAtom(vRaw, scope);
    } else {
      rawPositional.push(raw);
      positional.push(evalAtom(raw, scope));
    }
  }
  return { positional, rawPositional, named };
}

function applyLiquidFilter(value, filterExpr, scope) {
  const colonIdx = findClosingDelimiter(filterExpr, 0, ':');
  const name = (colonIdx === -1 ? filterExpr : filterExpr.slice(0, colonIdx)).trim();
  const argsRaw = colonIdx === -1 ? '' : filterExpr.slice(colonIdx + 1).trim();
  const { positional, rawPositional, named } = argsRaw
    ? parseFilterArgs(argsRaw, scope)
    : { positional: [], rawPositional: [], named: {} };

  switch (name) {
    case 'json':
      return JSON.stringify(value ?? null);

    case 'default':
      return isBlankValue(value) ? positional[0] : value;

    case 'strip_html':
      return String(value ?? '')
        .replace(/<[^>]*>/g, '')
        .trim();

    case 'strip_newlines':
      return String(value ?? '').replace(/\r?\n/g, '');

    case 'strip':
      return String(value ?? '').trim();

    case 'escape':
      return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    case 'append':
      return `${value ?? ''}${positional[0] ?? ''}`;

    case 'prepend':
      return `${positional[0] ?? ''}${value ?? ''}`;

    case 'divided_by': {
      const num = Number(value ?? 0);
      const divisor = Number(positional[0] ?? 1);
      if (divisor === 0) return 0;
      const isFloatLiteral = rawPositional[0] && rawPositional[0].includes('.');
      return isFloatLiteral ? num / divisor : Math.trunc(num / divisor);
    }

    case 'modulo':
      return Number(value ?? 0) % Number(positional[0] ?? 1);

    case 'times':
      return Number(value ?? 0) * Number(positional[0] ?? 1);

    case 'plus':
      return Number(value ?? 0) + Number(positional[0] ?? 0);

    case 'minus':
      return Number(value ?? 0) - Number(positional[0] ?? 0);

    case 'round': {
      const decimals = Number(positional[0] ?? 0);
      const factor = 10 ** decimals;
      return Math.round(Number(value ?? 0) * factor) / factor;
    }

    case 'money_without_currency':
      return (Number(value ?? 0) / 100).toFixed(2);

    case 'money':
      return `$${(Number(value ?? 0) / 100).toFixed(2)}`;

    case 'slice': {
      const str = String(value ?? '');
      const offset = Number(positional[0] ?? 0);
      const length = positional[1] !== undefined ? Number(positional[1]) : 1;
      const start = offset < 0 ? Math.max(str.length + offset, 0) : offset;
      return str.slice(start, start + length);
    }

    case 'replace':
      return String(value ?? '').split(String(positional[0] ?? '')).join(String(positional[1] ?? ''));

    case 'downcase':
      return String(value ?? '').toLowerCase();

    case 'upcase':
      return String(value ?? '').toUpperCase();

    case 'image_url': {
      const src = typeof value === 'object' && value !== null ? value.src : String(value ?? '');
      if (!src) return '';
      const width = named.width ?? positional[0];
      return width ? `${src}${src.includes('?') ? '&' : '?'}width=${width}` : src;
    }

    default:
      throw new Error(`Unsupported Liquid filter "${name}"`);
  }
}

function evalExpression(expr, scope) {
  const segments = splitOutsideQuotes(expr, '|');
  let val = evalAtom(segments[0], scope);
  for (let i = 1; i < segments.length; i++) {
    const filterStr = segments[i].trim();
    if (!filterStr) continue;
    val = applyLiquidFilter(val, filterStr, scope);
  }
  return val;
}

function evalComparison(clause, scope) {
  const operators = ['==', '!=', '>=', '<=', '>', '<', ' contains '];
  for (const op of operators) {
    const parts = splitOutsideQuotes(clause, op);
    if (parts.length === 2) {
      const left = evalExpression(parts[0], scope);
      const right = evalExpression(parts[1], scope);

      if (left === BLANK_SENTINEL || right === BLANK_SENTINEL) {
        const target = left === BLANK_SENTINEL ? right : left;
        const blank = isBlankValue(target);
        if (op === '==') return blank;
        if (op === '!=') return !blank;
      }

      switch (op) {
        case '==':
          return left === right;
        case '!=':
          return left !== right;
        case '>=':
          return Number(left) >= Number(right);
        case '<=':
          return Number(left) <= Number(right);
        case '>':
          return Number(left) > Number(right);
        case '<':
          return Number(left) < Number(right);
        case ' contains ':
          if (Array.isArray(left)) return left.includes(right);
          return String(left ?? '').includes(String(right ?? ''));
      }
    }
  }

  return isLiquidTruthy(evalExpression(clause, scope));
}

function evalCondition(condStr, scope) {
  const orGroups = splitOutsideQuotes(condStr, ' or ');
  return orGroups.some((group) => {
    const andClauses = splitOutsideQuotes(group, ' and ');
    return andClauses.every((clause) => evalComparison(clause.trim(), scope));
  });
}

function renderNodes(nodes, scope, runtimeErrors) {
  let out = '';

  for (const node of nodes) {
    try {
      switch (node.type) {
        case 'text':
          out += node.value;
          break;

        case 'output': {
          const val = evalExpression(node.expr, scope);
          if (val !== null && val !== undefined && val !== BLANK_SENTINEL) {
            out += String(val);
          }
          break;
        }

        case 'assign': {
          scope[node.varName] = evalExpression(node.expr, scope);
          break;
        }

        case 'capture': {
          scope[node.varName] = renderNodes(node.children, scope, runtimeErrors);
          break;
        }

        case 'if': {
          let matched = false;
          for (const branch of node.branches) {
            if (evalCondition(branch.condition, scope)) {
              out += renderNodes(branch.children, scope, runtimeErrors);
              matched = true;
              break;
            }
          }
          if (!matched && node.elseChildren) {
            out += renderNodes(node.elseChildren, scope, runtimeErrors);
          }
          break;
        }

        case 'unless': {
          if (!evalCondition(node.condition, scope)) {
            out += renderNodes(node.children, scope, runtimeErrors);
          } else if (node.elseChildren) {
            out += renderNodes(node.elseChildren, scope, runtimeErrors);
          }
          break;
        }

        case 'for': {
          const collection = evalExpression(node.collectionExpr, scope);
          if (Array.isArray(collection) && collection.length > 0) {
            const prevItem = scope[node.itemVar];
            const prevForloop = scope.forloop;

            for (let idx = 0; idx < collection.length; idx++) {
              scope[node.itemVar] = collection[idx];
              scope.forloop = {
                index: idx + 1,
                index0: idx,
                first: idx === 0,
                last: idx === collection.length - 1,
                length: collection.length
              };
              out += renderNodes(node.children, scope, runtimeErrors);
            }

            if (prevItem === undefined) delete scope[node.itemVar];
            else scope[node.itemVar] = prevItem;

            if (prevForloop === undefined) delete scope.forloop;
            else scope.forloop = prevForloop;
          }
          break;
        }
      }
    } catch (err) {
      runtimeErrors.push(`Line ${node.line ?? '?'}: ${err.message}`);
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Schema.org Product & Multi-Variant Offer Verification Engine
// ---------------------------------------------------------------------------

export function verifyLiquidSchema(snippetPath = DEFAULT_SNIPPET_PATH) {
  const resolvedPath = path.resolve(snippetPath);
  const errors = [];
  const checks = [];

  if (!fs.existsSync(resolvedPath)) {
    return {
      status: 'FAIL',
      file: resolvedPath,
      errors: [`Target Liquid snippet not found: ${resolvedPath}`],
      checks
    };
  }

  const source = fs.readFileSync(resolvedPath, 'utf8');

  // 1. Liquid Tokenization & AST Syntax Validation
  const { tokens, syntaxErrors: tokenErrors } = tokenizeLiquid(source);
  const { ast, syntaxErrors: astErrors } = parseLiquidAST(tokens);
  const allSyntaxErrors = [...tokenErrors, ...astErrors];

  if (allSyntaxErrors.length > 0) {
    errors.push(...allSyntaxErrors);
    checks.push({ name: 'liquid_syntax', passed: false, details: allSyntaxErrors.join('; ') });
    return { status: 'FAIL', file: resolvedPath, errors, checks };
  }
  checks.push({ name: 'liquid_syntax', passed: true, details: 'Zero Liquid syntax or block-balance errors.' });

  // 2. Static Variant-Awareness Check
  const usesSelectedOrFirst = source.includes('selected_or_first_available_variant');
  checks.push({
    name: 'uses_selected_or_first_available_variant',
    passed: usesSelectedOrFirst,
    details: usesSelectedOrFirst
      ? 'Template references product.selected_or_first_available_variant.'
      : 'Template ignores product.selected_or_first_available_variant (causes selected variant mismatch).'
  });
  if (!usesSelectedOrFirst) {
    errors.push('Liquid template must use product.selected_or_first_available_variant for active variant context.');
  }

  // 3. Render Simulation with Multi-Variant Shopify Product Fixture
  const fixture = createShopifyFixture();
  const runtimeErrors = [];
  const renderedHtml = renderNodes(ast.children, structuredClone(fixture), runtimeErrors);

  if (runtimeErrors.length > 0) {
    errors.push(...runtimeErrors);
    checks.push({ name: 'liquid_render', passed: false, details: runtimeErrors.join('; ') });
    return { status: 'FAIL', file: resolvedPath, errors, checks };
  }

  if (/\{\{|\{%/.test(renderedHtml)) {
    const msg = 'Rendered HTML still contains unparsed Liquid delimiters ({{ or {%).';
    errors.push(msg);
    checks.push({ name: 'liquid_render', passed: false, details: msg });
    return { status: 'FAIL', file: resolvedPath, errors, checks };
  }
  checks.push({ name: 'liquid_render', passed: true, details: 'Rendered cleanly with zero leftover delimiters.' });

  // 4. Extract & Strictly Parse <script type="application/ld+json">
  const scriptRegex = /<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  const matches = [...renderedHtml.matchAll(scriptRegex)];

  if (matches.length === 0) {
    const msg = 'No <script type="application/ld+json"> block found in rendered snippet.';
    errors.push(msg);
    checks.push({ name: 'jsonld_parse', passed: false, details: msg });
    return { status: 'FAIL', file: resolvedPath, errors, checks };
  }

  let parsedProduct = null;
  for (let idx = 0; idx < matches.length; idx++) {
    const rawJson = matches[idx][1].trim();
    try {
      const parsed = JSON.parse(rawJson);
      const candidates = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.['@graph'])
          ? parsed['@graph']
          : [parsed];
      const found = candidates.find((node) => node && node['@type'] === 'Product');
      if (found) parsedProduct = found;
    } catch (parseErr) {
      const msg = `Invalid JSON syntax inside <script type="application/ld+json"> (block #${idx + 1}): ${parseErr.message}`;
      errors.push(msg);
      checks.push({ name: 'jsonld_parse', passed: false, details: msg });
      return { status: 'FAIL', file: resolvedPath, errors, checks, renderedHtml };
    }
  }

  checks.push({ name: 'jsonld_parse', passed: true, details: 'Strict JSON.parse succeeded with zero syntax errors.' });

  // 5. Validate Schema.org Product Root Entity
  if (!parsedProduct) {
    const msg = 'JSON-LD does not contain an entity with "@type": "Product".';
    errors.push(msg);
    checks.push({ name: 'product_entity', passed: false, details: msg });
    return { status: 'FAIL', file: resolvedPath, errors, checks, renderedHtml };
  }

  const contextVal = String(parsedProduct['@context'] ?? '');
  if (!/^https?:\/\/schema\.org\/?$/i.test(contextVal)) {
    errors.push(`Invalid or missing "@context" on Product entity (got "${contextVal}").`);
  }

  const expectedActiveVariant = fixture.product.selected_or_first_available_variant;
  if (parsedProduct.name !== fixture.product.title) {
    errors.push(`Product "name" mismatch: expected "${fixture.product.title}", got "${parsedProduct.name}".`);
  }
  if (parsedProduct.sku !== expectedActiveVariant.sku) {
    errors.push(
      `Root Product "sku" mismatch for selected variant: expected "${expectedActiveVariant.sku}", got "${parsedProduct.sku}".`
    );
  }

  const productRootPassed =
    /^https?:\/\/schema\.org\/?$/i.test(contextVal) &&
    parsedProduct.name === fixture.product.title &&
    parsedProduct.sku === expectedActiveVariant.sku;

  checks.push({
    name: 'product_entity',
    passed: productRootPassed,
    details: productRootPassed
      ? `Verified @type=Product, name="${parsedProduct.name}", active sku="${parsedProduct.sku}".`
      : 'Root Product entity failed @context, name, or active selected-variant SKU check.'
  });

  // 6. Validate Multi-Variant Offers Array (Every Variant's price, sku, priceCurrency, availability, url)
  let offersList = [];
  if (Array.isArray(parsedProduct.offers)) {
    offersList = parsedProduct.offers;
  } else if (
    parsedProduct.offers &&
    parsedProduct.offers['@type'] === 'AggregateOffer' &&
    Array.isArray(parsedProduct.offers.offers)
  ) {
    offersList = parsedProduct.offers.offers;
  } else if (parsedProduct.offers && typeof parsedProduct.offers === 'object') {
    offersList = [parsedProduct.offers];
  }

  const expectedVariants = fixture.product.variants;
  if (offersList.length !== expectedVariants.length) {
    errors.push(
      `Variant Offer count mismatch: expected ${expectedVariants.length} variant offers, but JSON-LD emitted ${offersList.length}.`
    );
  }

  const verifiedVariants = [];

  for (const expectedVar of expectedVariants) {
    const expectedPrice = (expectedVar.price / 100).toFixed(2);
    const expectedAvailability = expectedVar.available
      ? 'https://schema.org/InStock'
      : 'https://schema.org/OutOfStock';
    const expectedUrl = `${fixture.shop.url}${expectedVar.url}`;

    const matchingOffer = offersList.find(
      (offer) =>
        offer &&
        (offer.sku === expectedVar.sku ||
          (typeof offer.url === 'string' && offer.url.endsWith(`variant=${expectedVar.id}`)))
    );

    if (!matchingOffer) {
      errors.push(
        `Missing Offer entry for variant "${expectedVar.title}" (SKU: ${expectedVar.sku}, ID: ${expectedVar.id}).`
      );
      continue;
    }

    const variantErrors = [];

    if (matchingOffer['@type'] !== 'Offer') {
      variantErrors.push(`@type must be "Offer" (got "${matchingOffer['@type']}")`);
    }

    if (matchingOffer.sku !== expectedVar.sku) {
      variantErrors.push(`sku expected "${expectedVar.sku}", got "${matchingOffer.sku ?? 'undefined'}"`);
    }

    const rawPriceStr = String(matchingOffer.price ?? '');
    const numericPrice = Number(rawPriceStr);
    if (!/^\d+\.\d{2}$/.test(rawPriceStr) || Math.abs(numericPrice - Number(expectedPrice)) > 0.001) {
      variantErrors.push(`price expected "${expectedPrice}", got "${rawPriceStr}"`);
    }

    if (matchingOffer.priceCurrency !== fixture.cart.currency.iso_code) {
      variantErrors.push(
        `priceCurrency expected "${fixture.cart.currency.iso_code}", got "${matchingOffer.priceCurrency ?? 'undefined'}"`
      );
    }

    const normalizedAvail = String(matchingOffer.availability ?? '').replace(/^http:/, 'https:');
    if (normalizedAvail !== expectedAvailability) {
      variantErrors.push(
        `availability expected "${expectedAvailability}", got "${matchingOffer.availability ?? 'undefined'}"`
      );
    }

    if (matchingOffer.url !== expectedUrl) {
      variantErrors.push(`url expected "${expectedUrl}", got "${matchingOffer.url ?? 'undefined'}"`);
    }

    if (variantErrors.length > 0) {
      errors.push(`Variant ${expectedVar.sku} failed QA: ${variantErrors.join('; ')}.`);
    } else {
      verifiedVariants.push({
        sku: expectedVar.sku,
        price: rawPriceStr,
        priceCurrency: matchingOffer.priceCurrency,
        availability: matchingOffer.availability,
        url: matchingOffer.url
      });
    }
  }

  const allOffersValid =
    offersList.length === expectedVariants.length && verifiedVariants.length === expectedVariants.length;

  checks.push({
    name: 'multi_variant_offers',
    passed: allOffersValid,
    details: allOffersValid
      ? `All ${verifiedVariants.length}/${expectedVariants.length} variants verified (price, sku, priceCurrency, availability, variant deep-link url).`
      : `Only ${verifiedVariants.length}/${expectedVariants.length} variants passed full Offer validation.`
  });

  return {
    status: errors.length === 0 ? 'PASS' : 'FAIL',
    file: path.relative(PROJECT_ROOT, resolvedPath).replace(/\\/g, '/'),
    verifiedVariantCount: verifiedVariants.length,
    expectedVariantCount: expectedVariants.length,
    verifiedVariants,
    checks,
    errors,
    parsedJsonLd: parsedProduct
  };
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  let targetFile = DEFAULT_SNIPPET_PATH;
  let jsonOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      jsonOnly = true;
    } else if ((arg === '--file' || arg === '--target') && argv[i + 1]) {
      targetFile = argv[++i];
    } else if (!arg.startsWith('--')) {
      targetFile = arg;
    }
  }

  return { targetFile, jsonOnly };
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  const { targetFile, jsonOnly } = parseCliArgs(process.argv.slice(2));
  const result = verifyLiquidSchema(targetFile);

  if (jsonOnly) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const badge = result.status === 'PASS' ? '[QA PASS]' : '[QA FAIL]';
    console.log(`${badge} Shopify Liquid JSON-LD Schema Gate — ${result.file}`);
    console.log(
      `Variants Verified: ${result.verifiedVariantCount ?? 0}/${result.expectedVariantCount ?? 3}`
    );
    for (const check of result.checks) {
      console.log(`  ${check.passed ? 'PASS' : 'FAIL'}  ${check.name}: ${check.details}`);
    }
    if (result.errors.length > 0) {
      console.error('\nBlocking QA Violations (PR Creation Prevented):');
      for (const err of result.errors) {
        console.error(`  - ${err}`);
      }
    }
  }

  process.exit(result.status === 'PASS' ? 0 : 1);
}
