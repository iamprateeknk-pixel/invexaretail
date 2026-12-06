#!/usr/bin/env node
// Lightweight, regex-based check for the prohibited patterns in AGENTS.md.
// This is best-effort, not a type-aware analysis: it flags likely violations
// for a human to confirm, and it is deliberately conservative (false
// negatives over false positives) so it stays cheap to run on every PR.
//
// Reports existing violations (the baseline, does not fail CI) separately
// from new violations (fails CI) per AGENTS.md / ADR-001..006, so adopting
// this script does not block on the ~8 pre-existing StockLedger write sites
// or the large pre-existing Float-quantity surface.
//
// Usage:
//   node scripts/architecture-lint.mjs            # report only
//   node scripts/architecture-lint.mjs --check     # exit 1 on new violations
//   node scripts/architecture-lint.mjs --update-baseline
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url))); // api/
const BASELINE_PATH = join(ROOT, 'scripts', 'architecture-lint-baseline.json');

function listFiles() {
  const out = execSync('git ls-files "src/**/*.ts"', { cwd: ROOT, encoding: 'utf8' });
  return out.split('\n').filter(Boolean).filter((f) => !f.endsWith('.test.ts'));
}

// Files allowed to write StockLedger/StockMovement/StockBalance directly
// (ADR-001 baseline + the canonical posting service). Anything else touching
// these tables is a new violation. The baseline files are not yet routed
// through InventoryPostingService (see docs/inventory-posting-coverage.md
// for why each one's field shape - onHand+quarantine transitions, reserved-
// only changes - does not map onto the service's current onHand-delta
// command shape) - they stay allowlisted, not because direct writes are
// fine there, but because the guide's own scope for this week is "block
// NEW direct writes," not "silently break the existing ones by revoking
// their access before they have anywhere else to go."
const STOCK_WRITE_ALLOWLIST = new Set([
  'src/lib/reservation.ts',
  'src/lib/transfer-receipt.ts',
  'src/lib/orders.ts',
  'src/lib/import-reversal.ts',
  'src/lib/exceptions.ts',
  'src/lib/persistence.ts',
  'src/routes/catalog-procurement.ts',
  'src/routes/operations-extension.ts',
  // routes/foundation.ts was retired in Week 8 (its one unique surface,
  // Branch management, migrated to routes/branches.ts, which does not
  // touch these tables) - no longer needed here.
  // The canonical service itself, and its reconciliation tooling.
  'src/lib/inventory-posting-service.ts',
  // Read-only journal-vs-balance comparison (SELECT only; never writes stock or history).
  'src/lib/stock-reconciliation.ts',
  // Adds ONE opening-balance journal row to balances that have no history; never edits a balance or a movement.
  'src/lib/opening-journal-backfill.ts',
  // Adds ONE journal row per touched balance after a legacy bulk stock change; never edits a balance or a movement.
  'src/lib/import-journal-sync.ts',
  // Test-only fixture: seeds known StockLedger rows for the stock-parity Postgres suites.
  // Never imported by production code - TEST_ONLY_MODULES below fails the lint if it ever is.
  'src/lib/repositories/stock-parity-harness.ts',
]);

// Modules that exist only to support tests. Importing one from production code (any
// non-.test.ts file under src/) is a violation: they bypass the posting service on purpose.
const TEST_ONLY_MODULES = ['stock-parity-harness'];

const RULES = [
  {
    id: 'runtime-ddl',
    description: 'CREATE/ALTER/DROP TABLE outside prisma/migrations (AGENTS.md #4, ADR-004)',
    test(file, line) {
      return /\b(CREATE|ALTER|DROP)\s+TABLE\b/i.test(line);
    },
  },
  {
    id: 'raw-error-envelope',
    description: 'Raw { message } error response in a P3-converted route file — use sendError / the ADR-006 envelope (issue #186)',
    test(file, line) {
      if (!RAW_ENVELOPE_FILES.has(file)) return false;
      return /res\.status\([45]\d\d\)\.json\(\{\s*message\b/.test(line);
    },
  },
  {
    id: 'direct-stock-write',
    description: 'StockLedger/StockMovement/StockBalance write outside the ADR-001 posting-service allowlist',
    test(file, line) {
      if (STOCK_WRITE_ALLOWLIST.has(file)) return false;
      // This projection query only reads and locks rows for count verification.
      if (file === 'src/lib/count-stock-revision.ts' &&
        line.trim() === 'SELECT sl.id, sl."lotId", sl.version, sl."lastUpdatedAt", sl."onHand" FROM "StockLedger" AS sl') return false;
      if (file === 'src/lib/repositories/studio-report-repository.ts' &&
        line.trim() === 'SELECT "itemId", "lotId", "companyId", "locationId", "onHand", "reserved", "quarantine" FROM "StockLedger"') return false;
      // The Director report uses this source in two SELECTs for recorded stock valuation.
      if (file === 'src/lib/repositories/director-repository.ts' &&
        line.trim() === 'FROM "StockLedger" AS ledger') return false;
      return /prisma\.(stockLedger|stockMovement|stockBalance)\.(create|update|upsert|createMany|updateMany)\(/.test(line)
        || /"(StockLedger|StockMovement|StockBalance)"/.test(line);
    },
  },
  {
    id: 'custom-crypto',
    description: 'Hand-rolled crypto instead of bcrypt/jsonwebtoken (AGENTS.md #5)',
    test(file, line) {
      return /createCipher(?!iv)|\bxorEncrypt\b|\bcustomEncrypt\b|Buffer\.from\([^)]*\)\s*\^/.test(line);
    },
  },
  {
    id: 'float-money',
    description: 'Float used for a money-like field in schema.prisma (AGENTS.md #3)',
    // Checked separately in run() against prisma/schema.prisma, not per-.ts-line.
    test() {
      return false;
    },
  },
  {
    id: 'unscoped-tenant-query',
    description: `prisma.<model>.* call with no companyId/tenantId nearby (AGENTS.md #2, ADR-002) - covers ${'`'}TENANT_SCOPED_MODELS${'`'} below, not the full OPERATIONAL_TENANT_TABLES list yet`,
    // Checked separately in run() with a multi-line window, not per-single-line.
    test() {
      return false;
    },
  },
  {
    id: 'bare-status-write',
    description: 'Transfer/Order/PurchaseOrder/StockCount/ReturnRequest status change outside its lifecycle module (AGENTS.md #7)',
    // Checked separately in run() with a multi-line window, not per-single-line.
    test() {
      return false;
    },
  },
];

// Week 16: AGENTS.md prohibited pattern #7's "standing follow-up" - a lint
// rule to catch a *new* bare status write outside the four lifecycle
// modules (transfer-lifecycle.ts, po-lifecycle.ts, returns-rma.ts,
// domain-policies.ts handles StockCount/Order itself). Same window-based
// approach as unscoped-tenant-query: flag `prisma.<model>.update(` whose
// nearby `data: { ... }` mentions `status`, unless the file is one of the
// lifecycle modules (or the model's own repository/command-service layer,
// where the lifecycle module's own transition function is what's calling
// through) or InventoryPostingService/reservation.ts's status column reads.
// [ULTRA] P3 (#186): the route files converted to the single ADR-006
// error envelope ({ error, code, traceId }). A raw `{ message }` error
// response in one of these files is a new violation (fails CI). The
// other ~40 route files still return raw shapes — they are the
// follow-up remainder on #186, not baseline, so the rule is scoped
// here instead of repo-wide.
const RAW_ENVELOPE_FILES = new Set([
  'src/routes/transfers.ts',
  'src/routes/opext-returns.ts',
  'src/routes/opext-orders.ts',
  'src/routes/core-counts.ts',
  'src/routes/catalog-procurement.ts',
  // The shared opext role guards (requireAdmin/requirePacker/...) live
  // here and were converted with the routes that call them.
  'src/routes/opext-shared.ts',
]);

const STATUS_WRITE_MODELS = ['transfer', 'order', 'purchaseOrder', 'stockCount', 'returnRequest'];
const STATUS_WRITE_ALLOWLIST = new Set([
  'src/lib/transfer-lifecycle.ts',
  'src/lib/po-lifecycle.ts',
  'src/lib/returns-rma.ts',
  'src/lib/domain-policies.ts',
]);
const STATUS_WRITE_WINDOW = 6; // lines to look ahead for a `status` field in the update's data

function findBareStatusWrites(file, lines) {
  if (STATUS_WRITE_ALLOWLIST.has(file)) return [];
  const violations = [];
  lines.forEach((line, idx) => {
    for (const model of STATUS_WRITE_MODELS) {
      const pattern = new RegExp(`prisma\\.${model}\\.(update|updateMany)\\(`);
      if (!pattern.test(line)) continue;
      const window = lines.slice(idx, idx + STATUS_WRITE_WINDOW).join('\n');
      if (!/\bstatus\s*:/.test(window)) continue;
      violations.push({ rule: 'bare-status-write', file, line: idx + 1, snippet: line.trim().slice(0, 160) });
    }
  });
  return violations;
}

// Week 15: widened from the original Item-only pilot. Still not the full
// OPERATIONAL_TENANT_TABLES list (a naive multi-line window check gets
// noisier the more models it covers, and some of that list - Bin, Job,
// AuditLog, etc. - has not been reviewed for whether tenantId/companyId is
// even the right nearby signal) - this covers the models this repo's own
// weeks of work have actually touched and reasoned about the scoping story
// for (see AGENTS.md's Tenant scope row and each model's own module-
// ownership row). Extending further is still standing follow-up.
const TENANT_SCOPED_MODELS = [
  'item', 'transfer', 'purchaseOrder', 'order', 'stockCount', 'returnRequest',
  'exceptionCase', 'importBatch', 'importRow', 'expiryAlert',
  // Plan M1 / P0-SEC-002..004: the models that previously had no company column at all.
  'assetCheckout', 'contextComment', 'userNotification', 'supplier', 'reorderRule',
];
const UNSCOPED_QUERY_WINDOW = 8; // lines to look ahead for a companyId/tenantId mention

function findUnscopedTenantQueries(file, lines) {
  const violations = [];
  lines.forEach((line, idx) => {
    for (const model of TENANT_SCOPED_MODELS) {
      const pattern = new RegExp(`prisma\\.${model}\\.(findMany|findFirst|findUnique|update|updateMany|delete|deleteMany|upsert|create|createMany)\\(`);
      if (!pattern.test(line)) continue;
      const window = lines.slice(idx, idx + UNSCOPED_QUERY_WINDOW).join('\n');
      if (/companyId|tenantId/.test(window)) continue;
      violations.push({ rule: 'unscoped-tenant-query', file, line: idx + 1, snippet: line.trim().slice(0, 160) });
    }
  });
  return violations;
}

const MONEY_FIELD_NAME = /^\s*\w*(price|cost|amount|total|tax|discount|freight|landedCost|mrp|value|refund)\w*\s+Float\b/i;

// `Model.field` pairs the money-name heuristic matches but which are not money, each with why.
// Keyed by model, not line number, so a schema edit elsewhere cannot silently re-hide or
// re-expose them. Adding one needs a reason a reviewer can check against the code.
const FLOAT_NOT_MONEY = new Map([
  // Per-company usage meter (API calls, imports...): a count, see incrementUsage in lib/saas/control-plane.ts.
  ['ControlPlaneUsage.value', 'usage meter count, not money'],
  // Offline-sync demo on-hand per company+item (lib/saas/control-plane-sync.ts): a quantity, part of the
  // pre-existing Float-quantity baseline docs/decimal-migration-plan.md covers - not a price or amount.
  ['ControlPlaneLedger.value', 'on-hand quantity (Float-quantity baseline), not money'],
]);

function run() {
  const files = listFiles();
  const violations = [];
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    const lines = text.split('\n');
    lines.forEach((line, idx) => {
      for (const rule of RULES) {
        if (rule.test(file, line)) {
          violations.push({ rule: rule.id, file, line: idx + 1, snippet: line.trim().slice(0, 160) });
        }
      }
    });
    violations.push(...findUnscopedTenantQueries(file, lines));
    lines.forEach((line, idx) => {
      if (!/^\s*(import|export)\b.*from\s+['"]/.test(line)) return;
      if (TEST_ONLY_MODULES.some((name) => line.includes(`/${name}.js'`) || line.includes(`/${name}.js"`) || line.includes(`/${name}'`))) {
        violations.push({ rule: 'direct-stock-write', file, line: idx + 1, snippet: `production import of test-only module: ${line.trim().slice(0, 120)}` });
      }
    });
    violations.push(...findBareStatusWrites(file, lines));
  }
  const schemaPath = join(ROOT, 'prisma', 'schema.prisma');
  if (existsSync(schemaPath)) {
    const schemaLines = readFileSync(schemaPath, 'utf8').split('\n');
    let model = null;
    schemaLines.forEach((line, idx) => {
      const opened = /^\s*model\s+(\w+)\s*\{/.exec(line);
      if (opened) model = opened[1];
      else if (/^\s*\}/.test(line)) model = null;
      const field = /^\s*(\w+)/.exec(line)?.[1];
      if (model && field && FLOAT_NOT_MONEY.has(`${model}.${field}`)) return;
      if (MONEY_FIELD_NAME.test(line)) {
        violations.push({ rule: 'float-money', file: 'prisma/schema.prisma', line: idx + 1, snippet: line.trim().slice(0, 160) });
      }
    });
  }
  return violations;
}

function loadBaseline() {
  if (!existsSync(BASELINE_PATH)) return [];
  return JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
}

function key(v) {
  return `${v.rule}::${v.file}::${v.line}`;
}

const args = process.argv.slice(2);
const violations = run();

if (args.includes('--update-baseline')) {
  writeFileSync(BASELINE_PATH, JSON.stringify(violations, null, 2) + '\n');
  console.log(`Wrote ${violations.length} baseline violations to ${relative(ROOT, BASELINE_PATH)}`);
  process.exit(0);
}

const baseline = new Set(loadBaseline().map(key));
const existing = violations.filter((v) => baseline.has(key(v)));
const fresh = violations.filter((v) => !baseline.has(key(v)));

for (const rule of RULES) {
  const ruleExisting = existing.filter((v) => v.rule === rule.id).length;
  const ruleFresh = fresh.filter((v) => v.rule === rule.id).length;
  console.log(`\n[${rule.id}] ${rule.description}`);
  console.log(`  existing (baseline, non-blocking): ${ruleExisting}`);
  console.log(`  new (blocking):                    ${ruleFresh}`);
}

if (fresh.length) {
  console.log('\nNew violations:');
  for (const v of fresh) console.log(`  ${v.file}:${v.line} [${v.rule}] ${v.snippet}`);
}

if (args.includes('--check') && fresh.length > 0) {
  console.error(`\narchitecture-lint: ${fresh.length} new violation(s). Fix them or, if intentional, update the ADR and run --update-baseline.`);
  process.exit(1);
}

console.log(`\narchitecture-lint: ${existing.length} existing (tracked), ${fresh.length} new violation(s).`);
