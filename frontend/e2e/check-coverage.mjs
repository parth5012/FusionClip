#!/usr/bin/env node
/**
 * E2E situation-coverage checker.
 *
 * The manifest (coverage-manifest.json) is the inventory of situations/cases
 * the e2e suite is expected to cover. Each row either:
 *   - maps to a real test (`spec` + `test` = substring of the test title), or
 *   - is explicitly excluded with a reason (not e2e-testable / duplicate).
 *
 * Coverage = rows covered / rows total. Exit code is non-zero unless 100%.
 * Orphan tests (tests no row references) are reported so the inventory can't
 * silently drift behind the suite.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'coverage-manifest.json'), 'utf8'));

// Swarm workers write their rows to manifest-fragments/<domain>.json so
// parallel PRs never edit the same manifest file. Merge them here.
const fragmentsDir = join(root, 'manifest-fragments');
if (existsSync(fragmentsDir)) {
  for (const fragment of readdirSync(fragmentsDir).filter((f) => f.endsWith('.json')).sort()) {
    const parsed = JSON.parse(readFileSync(join(fragmentsDir, fragment), 'utf8'));
    // Accept both a bare array and the {"rows": [...]} fragment envelope.
    manifest.rows.push(...(Array.isArray(parsed) ? parsed : parsed.rows));
  }
}

const specFiles = readdirSync(root).filter((f) => f.endsWith('.spec.ts')).sort();
const testsBySpec = new Map();
for (const file of specFiles) {
  const src = readFileSync(join(root, file), 'utf8');
  const titles = [];
  for (const m of src.matchAll(/(?:^|\s)test\(\s*(['"`])((?:\\.|(?!\1)[^\\])*?)\1/gm)) {
    titles.push(m[2]);
  }
  testsBySpec.set(file, titles);
}

const rows = manifest.rows;
const uncovered = [];
const excluded = [];
const invalidExclusions = [];
const referenced = new Set();
let covered = 0;

for (const row of rows) {
  if (row.excluded) {
    // An exclusion must carry a real reason - `true` is not a justification.
    if (typeof row.excluded !== 'string' || row.excluded.trim().length < 10) {
      invalidExclusions.push(row);
    }
    covered++;
    excluded.push(row);
    continue;
  }
  const titles = testsBySpec.get(row.spec) || [];
  const match = titles.find((t) => t.includes(row.test));
  if (match) {
    covered++;
    referenced.add(`${row.spec}::${match}`);
  } else {
    uncovered.push(row);
  }
}

const orphans = [];
for (const [spec, titles] of testsBySpec) {
  for (const title of titles) {
    if (!referenced.has(`${spec}::${title}`)) orphans.push(`${spec}::${title}`);
  }
}

const total = rows.length;
const pct = total === 0 ? 100 : (covered / total) * 100;
console.log(`e2e situation coverage: ${covered}/${total} (${pct.toFixed(1)}%)`);
console.log(`  by test: ${covered - excluded.length}, excluded: ${excluded.length}`);

if (excluded.length) {
  console.log('\nExcluded situations (review these - they count as covered):');
  for (const row of excluded) console.log(`  - [${row.id}] ${row.area}: ${row.situation} (${row.excluded})`);
}

if (uncovered.length) {
  console.log('\nUncovered situations:');
  for (const row of uncovered) console.log(`  - [${row.id}] ${row.area}: ${row.situation}`);
}

if (invalidExclusions.length) {
  console.log('\nExclusions without a real reason (replace with why it cannot be e2e-tested):');
  for (const row of invalidExclusions) console.log(`  - [${row.id}] ${row.area}: ${row.situation}`);
}

if (orphans.length) {
  console.log('\nWARN: tests not referenced by the manifest (add rows or exclude):');
  for (const orphan of orphans) console.log(`  - ${orphan}`);
}

process.exit(uncovered.length === 0 && invalidExclusions.length === 0 ? 0 : 1);
