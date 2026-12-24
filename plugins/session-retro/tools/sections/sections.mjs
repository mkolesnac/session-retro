#!/usr/bin/env node
/**
 * session-retro sections (trial, not in the tool table): which sections of the instruction files
 * the agents loaded, what each cost to carry, and whether what the agent did afterwards shows a
 * trace of it. Calls no model and changes nothing.
 *
 * Usage: node sections.mjs [--session <id>[,<id>]] [--command <name>] [--days <n>]
 *                          [--projects <regex>] [--file <regex>] [--top <n>] [--out <file.json>]
 *                          [--scratch yes]
 *
 *   --session   only these sessions (a prefix is enough)
 *   --command   only sessions the slash command <name> opened (a plugin's prefix may be left out)
 *   --days      only sessions whose main transcript changed in the last <n> days (default 30)
 *   --projects  the transcript folders to read, by name, under the projects folder; without it,
 *               this project's own
 *   --file      only instruction files whose name matches
 *   --scratch   also markdown in a temporary folder that no agent wrote with an edit tool: a copy
 *               or a bundle of the instructions that a script made
 *
 * "no trace" is a lead to read, never a finding: a rule that was followed ("never push to main")
 * leaves none. `rules` counts such lines. Costs are input-token equivalents, as in `profile`.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { projectContext, projectsDir } from '../../lib/projectRoot.mjs';
import { readLines, sessionFiles, subagentFiles } from '../../lib/transcripts.mjs';
import { commandName, parseLine, promptText, transcriptCost } from '../profile/sessionLib.mjs';
import { agentRecord, sectionTable } from './sectionsLib.mjs';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  const flag = process.argv[i];
  if (!['--session', '--command', '--days', '--projects', '--file', '--top', '--out', '--scratch'].includes(flag) || process.argv[i + 1] === undefined) {
    console.error(`session-retro sections: unexpected or incomplete argument ${flag}`);
    process.exit(2);
  }
  args[flag.slice(2)] = process.argv[i + 1];
}
const top = Number(args.top ?? 40);
const root = projectsDir();
const dirs = args.projects ? readdirSync(root).filter((d) => new RegExp(args.projects).test(d)).map((d) => join(root, d)) : projectContext().transcriptDirs;
const since = Date.now() - Number(args.days ?? 30) * 864e5;
const wanted = args.session?.split(',');

/** The slash command that opened a session, without its plugin's prefix. */
function openedBy(lines) {
  for (const line of lines) {
    const o = parseLine(line);
    if (o?.type !== 'user' || o.isMeta) continue;
    const text = promptText(o.message?.content);
    const name = text ? commandName(text) : null;
    if (name && !['clear', 'model', 'effort', 'login', 'config'].includes(name.replace(/^\//, ''))) return name.replace(/^\//, '');
    if (text && !name) return null;
  }
  return null;
}

const home = homedir();
const TMP = /^(\/private)?\/tmp\/|\/scratchpad\//;
/** One name for a file in every session: a plugin's without its version, a project's from its root. */
function keyOf(path, cwd) {
  if (TMP.test(path)) return `(scratch) ${path.split('/').pop()}`;
  const plugin = /\/plugins\/cache\/[^/]+\/([^/]+)\/[^/]+\/(.+)$/.exec(path);
  if (plugin) return `[${plugin[1]}] ${plugin[2]}`;
  if (cwd && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
const only = args.file ? new RegExp(args.file) : null;
const skip = (key, path) => (TMP.test(path) && !args.scratch) || /\/node_modules\/|\/projects\/[^/]+\/memory\//.test(path) || Boolean(only && !only.test(key));

const agents = [];
const sessions = [];
for (const f of sessionFiles(dirs.filter((d) => existsSync(d)))) {
  if (wanted ? !wanted.some((w) => f.id.startsWith(w)) : f.stat.mtimeMs < since) continue;
  const lines = readLines(f.path);
  const command = openedBy(lines);
  if (args.command && command?.split(':').pop() !== args.command) continue;
  let cost = transcriptCost(lines);
  const add = (id, label, record) => agents.push({ id, session: f.id, label, record });
  add('main', 'main thread', agentRecord(lines));
  for (const s of subagentFiles(f)) {
    const meta = s.path.replace(/\.jsonl$/, '.meta.json');
    const own = readLines(s.path);
    cost += transcriptCost(own);
    add(s.id, existsSync(meta) ? (JSON.parse(readFileSync(meta, 'utf8')).description ?? s.id) : s.id, agentRecord(own));
  }
  sessions.push({ id: f.id, folder: f.dir.split('/').pop(), command, cost });
}
if (!sessions.length) {
  console.error('session-retro sections: no session matches');
  process.exit(1);
}

const rows = sectionTable(agents, { keyOf, skip });
const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n)));
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const total = sessions.reduce((n, s) => n + s.cost, 0);
const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
const pct = (n) => `${((100 * n) / total).toFixed(1)}%`;

console.log(`${sessions.length} session(s), ${agents.length} agents, cost ${k(total)}`);
for (const s of sessions) console.log(`  ${s.id.slice(0, 8)}  ${k(s.cost).padStart(6)}  ${s.command ? `/${s.command}` : '-'}  ${s.folder}`);
const types = {};
for (const a of agents) for (const [t, n] of Object.entries(a.record.attachments)) types[t] = (types[t] ?? 0) + n;
console.log(`attachment types: ${Object.entries(types).map(([t, n]) => `${t} ${n}`).join(', ') || 'none'}`);
const via = {};
for (const a of agents) for (const l of a.record.loads) via[l.via] = (via[l.via] ?? 0) + 1;
console.log(`loads: ${Object.entries(via).map(([t, n]) => `${t} ${n}`).join(', ')}; markdown printed by shell commands and not counted: ${sum(agents, (a) => a.record.missed)}`);
console.log(`instruction text carried: ${k(sum(rows, (r) => r.cost))} (${pct(sum(rows, (r) => r.cost))} of cost); in loads with no trace: ${k(sum(rows, (r) => r.untracedCost))} (${pct(sum(rows, (r) => r.untracedCost))})`);

console.log('\n## By file\n  cost  no trace  sections  agents  file');
const files = new Map();
for (const r of rows) files.set(r.file, [...(files.get(r.file) ?? []), r]);
for (const [file, list] of [...files].sort((a, b) => sum(b[1], (r) => r.cost) - sum(a[1], (r) => r.cost)).slice(0, top)) {
  console.log(`${k(sum(list, (r) => r.cost)).padStart(6)}  ${k(sum(list, (r) => r.untracedCost)).padStart(8)}  ${String(list.length).padStart(8)}  ${String(new Set(list.flatMap((r) => r.loads.map((l) => `${l.session}/${l.agent}`))).size).padStart(6)}  ${file}`);
}

const line = (r) => `${k(r.untracedCost).padStart(8)}  ${k(r.cost).padStart(6)}  ${k(r.chars).padStart(6)}  ${String(r.agents).padStart(6)}  ${String(r.sessions).padStart(8)}  ${`${r.strong}/${r.weak}/${r.none}`.padStart(9)}  ${String(r.rules).padStart(5)}  ${String(r.canTrace).padStart(5)}  ${clip(r.file, 60)} › ${clip(r.heading, 70)}`;
const head = 'no trace    cost   chars  agents  sessions  s/w/none   rules  names  section';
console.log(`\n## Sections by what their loads without a trace cost (${rows.length})\ns/w/none = agents that ran, opened, wrote or cited something of it / only shared its words / showed nothing; names = the names it holds that could leave a trace\n${head}`);
for (const r of rows.slice(0, top)) console.log(line(r));

const never = rows.filter((r) => r.none === r.agents);
console.log(`\n## Sections no agent showed a trace of (${never.length}, ${k(sum(never, (r) => r.cost))}, ${pct(sum(never, (r) => r.cost))} of cost)\n${head}`);
for (const r of never.slice(0, top)) console.log(line(r));

if (args.out) {
  writeFileSync(args.out, JSON.stringify({ sessions, rows }, null, 1));
  console.log(`\nfull table: ${args.out}`);
}
