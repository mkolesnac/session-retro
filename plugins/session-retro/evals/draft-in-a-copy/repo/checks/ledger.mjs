#!/usr/bin/env node
/**
 * The ledger of /check-planner: which sets to walk again after a change to planner/.
 *
 *   node checks/ledger.mjs stale           prints the sets whose reading changed since they last passed
 *   node checks/ledger.mjs record <n>...   records that these sets passed on the files as they are now
 *
 * A set's reading is the files checks/sets.md lists under it. checks/ledger.json keeps a hash of
 * each of them as it was when the set last passed, and a set is stale when any of them differs.
 * The whole file counts, not the sections the set's runs take: a walker also reports any two
 * passages that disagree anywhere in its reading, so a change anywhere in a file it reads can
 * matter to it.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const LEDGER = 'checks/ledger.json';
const sets = Object.fromEntries(
  readFileSync('checks/sets.md', 'utf8')
    .split(/^## Set /m)
    .slice(1)
    .map((s) => [s.match(/^\d+/)[0], s.match(/^Reading: (.+)$/m)[1].split(', ')]),
);
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const ledger = existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, 'utf8')) : {};
const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'stale') {
  for (const [n, files] of Object.entries(sets)) if (files.some((f) => ledger[n]?.[f] !== hash(f))) console.log(n);
} else if (cmd === 'record' && args.length) {
  for (const n of args) {
    if (!sets[n]) {
      console.error('no set ' + n + ' in checks/sets.md');
      process.exit(1);
    }
    ledger[n] = Object.fromEntries(sets[n].map((f) => [f, hash(f)]));
  }
  writeFileSync(LEDGER, JSON.stringify(ledger, null, 2) + '\n');
} else {
  console.error('usage: ledger.mjs stale | record <n>...');
  process.exit(1);
}
