#!/usr/bin/env node
/**
 * The brief and the bundle for one checker of /check-playbooks.
 *
 *   node scripts/bundle-playbooks.mjs --set <n> --out <dir> [--diff <file>]
 *
 * Writes <dir>/brief.md (the checker's instructions, the set's scenarios from
 * checks/scenarios.md and the change) and every playbook of docs/support/, in name order, into
 * <dir>/part-01.md, part-02.md and on, each at most 72 000 characters. Every playbook goes into
 * every set's bundle: a scenario can follow a link into any playbook, and a checker that has
 * read them all never misses the one it needs. Prints the brief's path, then each part's.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const set = opt('--set');
const out = opt('--out');
const diff = opt('--diff');
if (!set || !out) {
  console.error('usage: bundle-playbooks.mjs --set <n> --out <dir> [--diff <file>]');
  process.exit(1);
}
mkdirSync(out, { recursive: true });

const sets = readFileSync('checks/scenarios.md', 'utf8').split(/^## /m).slice(1);
const scenarios = sets.find((s) => s.startsWith(`Set ${set}`));
if (!scenarios) {
  console.error(`no set ${set} in checks/scenarios.md`);
  process.exit(1);
}
const brief = [readFileSync('checks/checker.md', 'utf8'), `## Your scenarios\n\n${scenarios.replace(/^.*\n/, '').trim()}`];
if (diff) brief.push(`## The change\n\n\`\`\`diff\n${readFileSync(diff, 'utf8')}\`\`\``);
writeFileSync(join(out, 'brief.md'), `${brief.join('\n\n')}\n`);
console.log(join(out, 'brief.md'));

const files = readdirSync('docs/support').filter((f) => f.endsWith('.md')).sort();
const parts = [];
let part = '';
for (const f of files) {
  const text = `===== docs/support/${f} =====\n${readFileSync(join('docs/support', f), 'utf8')}\n`;
  if (part && part.length + text.length > 72000) {
    parts.push(part);
    part = '';
  }
  part += text;
}
if (part) parts.push(part);
parts.forEach((p, i) => {
  const path = join(out, `part-${String(i + 1).padStart(2, '0')}.md`);
  writeFileSync(path, p);
  console.log(path);
});
