#!/usr/bin/env node
/**
 * session-retro savings -- what the fixes a retro made have saved since: for each recorded fix,
 * an estimate of the tokens and the agent time, from the session ledger. The retro records a
 * fix when it has applied it (`savings add`), with what the job cost before; the session
 * watcher's ledger says which later sessions used it.
 *
 * Usage:
 *   session-retro savings [--json]
 *
 *   session-retro savings add --tool <tool> --kind <n> --sessions <id,id,...> [--session <id>]
 *   session-retro savings add --tool <tool> --fetch <url>
 *   session-retro savings add --hook <script>
 *
 *   --tool <tool>       the committed script the fix added or changed, as a path from the
 *                       project's root (`scripts/trail-shot.mjs`, under the settings' scriptDirs),
 *                       or an installed plugin's tool (`"trail-kit validate"`)
 *   --kind <n>          it replaces a throwaway script sessions wrote by hand: the kind's number
 *                       in the profile (`kind 3: ...`)
 *   --sessions <ids>    with --kind: the earlier sessions confirmed to have done that job by
 *                       hand, separated by commas; the first 8 characters of an id are enough.
 *                       The profiled session is added by itself
 *   --session <id>      with --kind: the profiled session, when it is not the one this runs in
 *   --fetch <url>       it replaces a page that several agents of one session each fetched: the
 *                       page, or the address its pages start with. The sessions of the last 30
 *                       days that did so are found from their transcripts
 *   --hook <script>     the fix is a hook that refuses a call: only its refusals are counted, since
 *                       what a mistake would have cost is not known
 *   --replace           record a fix that is already recorded again, from now on: what was
 *                       counted for it until now is dropped
 *   --json              the report as data
 *
 * saved = jobs replaced × (what a job cost by hand − what the same work costs with the tool).
 * A job is one session's worth of the work, however many calls it took. The jobs replaced are
 * the later sessions that used the tool, at most as many as would have done the job by hand at
 * the rate before the fix. Each figure is a range: the low end takes off the sessions that
 * still did the job by hand and uses the cheaper of the earlier jobs, the high end the dearer
 * ones. Cost is in input-token equivalents, as in `session-retro profile`, and counts the model
 * calls that made the tool calls, not what their results added to later ones. Time is agent
 * time: that of agents that ran side by side is added up.
 *
 * A fix that only changed a text (a brief, an instruction) leaves no call to count, so it is
 * not recorded here. The records are in `fixes.jsonl` in the project's user state folder. No
 * model call. Runs in the project's directory.
 *
 * Exit codes: 0 done (nothing recorded included), 1 the fix could not be recorded, 2 used wrongly.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig } from '../../lib/config.mjs';
import { DEFAULTS } from '../../lib/defaults.mjs';
import { RetroError } from '../../lib/errors.mjs';
import { installedDispatchers } from '../../lib/plugins.mjs';
import { projectRoots } from '../../lib/projectRoot.mjs';
import { allTranscripts, readLines, sessionFiles } from '../../lib/transcripts.mjs';
import { ledgerFile } from '../ledger/ledgerFile.mjs';
import { parseLedger, reportable } from '../ledger/ledgerLib.mjs';
import { projectRelative } from '../profile/scriptHistoryLib.mjs';
import { profileTranscript, sessionToProfile } from '../profile/sessionLib.mjs';
import { FIX_VERSION, FIXES_FILE, fixKey, jobByHand, parseFixes, repeatedFetches, savingOf } from './savingsLib.mjs';

function die(msg, code = 2) {
  console.error(`session-retro savings: ${msg}`);
  process.exit(code);
}

const fmtK = (n) => (Math.abs(n) >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : Math.abs(n) >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));
const fmtDur = (ms) => {
  const s = Math.round(ms / 1000);
  if (Math.abs(s) < 90) return `${s}s`;
  const m = Math.round(s / 60);
  return Math.abs(m) < 90 ? `${m}m` : `${(m / 60).toFixed(1)}h`;
};
const fmtRange = ([low, high], f) => (f(low) === f(high) ? f(low) : `${f(low)} to ${f(high)}`);
const fmtJobs = (n) => String(Math.round(n * 10) / 10);
const day = (iso) => iso.slice(0, 10);
/** What the earlier sessions did, for each kind of fix. */
const before = (kind) => (kind === 'fetch' ? 'had a page fetched again by another agent' : 'did the job by hand');

const VALUES = ['--tool', '--kind', '--sessions', '--session', '--fetch', '--hook'];

function parseArgs(argv) {
  const add = argv[0] === 'add';
  const o = { add };
  for (let i = add ? 1 : 0; i < argv.length; i++) {
    const a = argv[i];
    if (add && VALUES.includes(a)) {
      if (argv[i + 1] === undefined) die(`${a} needs a value`);
      o[a.slice(2)] = argv[++i];
    } else if (add && a === '--replace') o.replace = true;
    else if (!add && a === '--json') o.json = true;
    else die(`unknown argument "${a}" (--help for the usage)`);
  }
  if (!add) return o;
  if (Boolean(o.tool) === Boolean(o.hook)) die('add takes --tool <tool> or --hook <script>');
  if (o.hook && (o.kind || o.fetch || o.sessions || o.session)) die('--hook takes no other option: only its refusals are counted');
  if (o.tool && Boolean(o.kind) === Boolean(o.fetch)) die('--tool needs what it replaces: --kind <n> with --sessions, or --fetch <url>');
  if (o.kind && !/^[1-9]\d*$/.test(o.kind)) die("--kind takes the number the profile gives a kind of throwaway script (1 for `kind 1:`)");
  if (o.kind && !o.sessions) die('--kind needs --sessions: the earlier sessions confirmed to have done the job by hand');
  if (o.fetch && (o.sessions || o.session)) die('--fetch finds its sessions itself');
  if (o.fetch && !/^https?:\/\/[^/]/.test(o.fetch)) die('--fetch takes an address that starts with http:// or https://');
  return o;
}

/** The committed tool `name` as the ledger names it, or the end of the run: one it would never count is refused. */
function committedTool(project, name) {
  const roots = projectRoots(project);
  const [dispatcher, tool, ...rest] = name.trim().split(/\s+/);
  if (tool) {
    if (rest.length || !installedDispatchers().includes(dispatcher)) die(`"${name}" is not an installed plugin's tool (<command> <subcommand>)`, 1);
    return `${dispatcher} ${tool}`;
  }
  const path = projectRelative(name, roots);
  if (!path || !existsSync(join(project.projectRoot, path))) die(`${name}: no such file in the project (${project.projectRoot})`, 1);
  if (!project.scriptDirs.some((d) => path.startsWith(`${d.replace(/\/+$/, '')}/`))) {
    die(`${path} is under none of the project's script folders (${project.scriptDirs.join(', ') || 'none'}), so no session's use of it is recorded`, 1);
  }
  return path;
}

/** The jobs earlier sessions did by hand, from the profile's kind of throwaway script and the sessions confirmed. */
function jobsOfKind(opts) {
  const id = sessionToProfile(process.env, opts.session ?? null);
  const path = id && join(tmpdir(), 'session-retro', `${id}.json`);
  if (!path || !existsSync(path)) die(`no profile of session ${id ?? '(none named)'}: run session-retro profile first`, 1);
  const profile = JSON.parse(readFileSync(path, 'utf8'));
  const groups = profile.scripts?.groups ?? [];
  const group = groups.find((g) => g.kind === Number(opts.kind));
  if (!group) die(`the profile has no kind ${opts.kind} (it has ${groups.length})`, 1);
  const jobs = [];
  const own = (group.scripts ?? []).filter((s) => s.session === profile.session);
  const mine = jobByHand(own, (agent) => profile.agents.find((a) => a.id === agent && !a.session)?.calls);
  if (mine) jobs.push({ session: profile.session, ...mine });
  for (const want of new Set(opts.sessions.split(',').map((s) => s.trim()).filter(Boolean))) {
    if (want.length < 8) die(`--sessions ${want}: give at least the first 8 characters of the id`);
    const earlier = group.earlierSessions.find((e) => e.session.startsWith(want));
    if (!earlier) die(`session ${want} wrote no script of kind ${opts.kind} (${group.names.join(', ')}): the profile's scripts.groups lists those that did`, 1);
    if (jobs.some((j) => j.session === earlier.session)) continue;
    const read = new Map();
    const callsOf = (agent) => {
      const at = earlier.scripts.find((s) => s.agent === agent)?.path;
      if (!read.has(agent)) read.set(agent, at && existsSync(at) ? profileTranscript(readLines(at)).calls : []);
      return read.get(agent);
    };
    const job = jobByHand(earlier.scripts, callsOf);
    if (!job) die(`session ${earlier.session}: its transcript no longer holds the script`, 1);
    jobs.push({ session: earlier.session, ...job });
  }
  return { jobs, what: group.names.join(', ') };
}

/** The sessions of the window in which several agents fetched a page under `url`, with what the repeats cost. */
function jobsOfFetch(project, url, since) {
  const bySession = new Map();
  const host = new URL(url).host;
  for (const t of allTranscripts(project.transcriptDirs)) {
    try {
      if (statSync(t.path).mtimeMs < since) continue;
      const lines = readLines(t.path);
      if (!lines.some((l) => l.includes(host) && l.includes('"tool_use"'))) continue;
      bySession.set(t.session, [...(bySession.get(t.session) ?? []), { id: t.agent, calls: profileTranscript(lines).calls }]);
    } catch {
      // other live sessions remove transcripts while this runs
    }
  }
  const jobs = [];
  for (const [session, agents] of bySession) {
    const job = repeatedFetches(agents, url);
    if (job) jobs.push({ session, ...job });
  }
  if (!jobs.length) die(`no session of the last ${DEFAULTS.historyDays} days had a page under ${url} fetched by several agents`, 1);
  return { jobs, what: url };
}

function add(project, path, opts) {
  const fixes = parseFixes(existsSync(path) ? readFileSync(path, 'utf8') : '');
  const at = new Date().toISOString();
  let fix;
  if (opts.hook) {
    const hook = projectRelative(opts.hook, projectRoots(project));
    if (!hook || !existsSync(join(project.projectRoot, hook))) die(`${opts.hook}: no such file in the project (${project.projectRoot})`, 1);
    fix = { v: FIX_VERSION, at, hook };
  } else {
    fix = { v: FIX_VERSION, at, tool: committedTool(project, opts.tool) };
  }
  const known = fixes.find((f) => fixKey(f) === fixKey(fix));
  if (known && !opts.replace) die(`${fix.tool ?? fix.hook} is recorded since ${day(known.at)}: --replace starts it again from now and drops what was counted until now`, 1);
  if (fix.tool) {
    const since = Date.now() - DEFAULTS.historyDays * 864e5;
    const { jobs, what } = opts.fetch ? jobsOfFetch(project, opts.fetch, since) : jobsOfKind(opts);
    const sessions = sessionFiles(project.transcriptDirs).filter((s) => s.stat.mtimeMs >= since).length;
    fix.before = { kind: opts.fetch ? 'fetch' : 'script', what, days: DEFAULTS.historyDays, sessions: Math.max(sessions, jobs.length), jobs };
  }
  mkdirSync(project.userStateDir, { recursive: true });
  appendFileSync(path, `${JSON.stringify(fix)}\n`);
  if (fix.hook) console.log(`Recorded the hook ${fix.hook}: session-retro savings counts its refusals from now on.`);
  else {
    const s = savingOf(fix, []);
    console.log(
      `Recorded ${fix.tool}: ${s.before.jobs} of the last ${fix.before.days} days' ${s.before.sessions} sessions ${before(fix.before.kind)} (${fix.before.what}), ` +
        `at a median of ${fmtK(s.before.medianCost)} input-token equivalents and ${fmtDur(s.before.medianMs)} of agent time. session-retro savings counts from now on.`,
    );
  }
}

function report(fixes, entries, json) {
  const rows = fixes.map((f) => savingOf(f, entries));
  const tools = rows.filter((r) => r.tool);
  const total = (k) => [0, 1].map((i) => tools.reduce((s, r) => s + r[k][i], 0));
  if (json) {
    process.stdout.write(`${JSON.stringify({ fixes: rows, total: { cost: total('cost'), ms: total('ms') } }, null, 1)}\n`);
    return;
  }
  if (!rows.length) {
    console.log('No fix is recorded yet. A retro records the ones it applies (session-retro savings add).');
    return;
  }
  console.log(`# Savings: ${rows.length} fix(es) recorded since ${day(fixes.map((f) => f.at).sort()[0])}`);
  if (tools.length) {
    console.log('Estimates. saved = jobs replaced × (a job by hand − the same work with the tool); jobs replaced = later sessions');
    console.log('that used the tool, at most as many as did the job by hand at the earlier rate. Cost in input-token equivalents; time = agent time.');
    console.log('');
    console.log('sessions  used it  by hand  jobs replaced  cost saved        time saved        since       tool');
    for (const r of tools) {
      console.log(
        `${String(r.sessions).padStart(8)}  ${String(r.used).padStart(7)}  ${String(r.byHand).padStart(7)}  ${fmtRange(r.jobs, fmtJobs).padStart(13)}  ` +
          `${fmtRange(r.cost, fmtK).padEnd(16)}  ${fmtRange(r.ms, fmtDur).padEnd(16)}  ${day(r.at)}  ${r.tool}`,
      );
      console.log(`          before: ${r.before.jobs} of ${r.before.sessions} sessions ${before(r.before.kind)}, median ${fmtK(r.before.medianCost)} and ${fmtDur(r.before.medianMs)} each`);
    }
    console.log(`total saved: cost ${fmtRange(total('cost'), fmtK)}, agent time ${fmtRange(total('ms'), fmtDur)}`);
  }
  const hooks = rows.filter((r) => r.hook);
  if (hooks.length) {
    console.log('');
    console.log('Hooks: what a refused call would have cost is not known, so only the refusals are counted.');
    for (const r of hooks) console.log(`${r.refusals} call(s) refused in ${r.sessionsRefused} of ${r.sessions} session(s) since ${day(r.at)}  ${r.hook}`);
  }
}

const opts = parseArgs(process.argv.slice(2));
let project;
try {
  project = loadConfig();
} catch (err) {
  if (!(err instanceof RetroError)) throw err;
  console.error(`session-retro savings: ${err.message}`);
  for (const d of err.details) console.error(`  ${d}`);
  process.exit(err.exitCode);
}
const path = join(project.userStateDir, FIXES_FILE);
if (opts.add) add(project, path, opts);
else {
  const ledger = ledgerFile(project);
  report(parseFixes(existsSync(path) ? readFileSync(path, 'utf8') : ''), reportable(existsSync(ledger) ? parseLedger(readFileSync(ledger, 'utf8')) : []), opts.json);
}
