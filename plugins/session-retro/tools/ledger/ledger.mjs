#!/usr/bin/env node
/**
 * session-retro ledger -- what the project's sessions cost per slash command, from the session
 * ledger the session watcher keeps (`~/.cache/session-retro/<project slug>/ledger.jsonl`, one
 * line per finished session; tools/ledger/ledgerLib.mjs). Sessions are grouped by the slash
 * command that opened them, its arguments aside; sessions opened by a plain message are one
 * group. Sessions opened by one command do the same job each time, so comparing them before
 * and after a change to the harness is how a fix shows what it saved: sessions in general
 * vary too much to compare with each other.
 *
 * Usage:
 *   session-retro ledger [--days <n>] [--min-sessions <n>] [--json]
 *   session-retro ledger --command <name> [--split <YYYY-MM-DD>] [--days <n>] [--json]
 *
 *   --days <n>          only sessions that ended in the last n days (default: all); the
 *                       medians and the change are made from those sessions only
 *   --min-sessions <n>  only commands with at least n sessions (default 1)
 *   --command <name>    every session of one command, oldest first; the name with or without
 *                       its slash (`check-feed`, `/session-retro:retro`), or `none` for the
 *                       sessions opened by a plain message
 *   --split <day>       with --command <name>, not `none`: that command's sessions that ended before the day
 *                       (UTC) against those that ended on it or later, such as before and
 *                       after a fix landed: each side's count and median cost and active
 *                       time, and the change, given when each side has 2 sessions or more
 *   --json              the same as data
 *
 *   session-retro ledger backfill [--days <n>]
 *
 *   profiles the project's earlier sessions that are not in the ledger yet, those whose
 *   transcript changed in the last n days (default 30), oldest first, and adds a line for
 *   each, marked `backfill: true`. The watcher only records sessions that end while it is
 *   on, so without a backfill the ledger starts empty. The session it runs in is left out:
 *   it has not ended. It keeps no notes. It reads every transcript it profiles, so on a long
 *   history it takes minutes; it prints its progress on stderr and what it added on stdout.
 *
 * The report leaves out sessions interrupted before the model replied (no turns), which the
 * ledger keeps so that a backfill does not add them again.
 *
 * Cost is in input-token equivalents, as in `session-retro profile`. Active time is wall time
 * minus the time spent waiting on the user. A command's change compares the median of its
 * latest third of sessions with that of its earliest third (rounded down), from 6 sessions on.
 *
 * The report reads only the ledger; the backfill reads transcripts. Neither makes a model
 * call. Runs in the project's directory.
 *
 * Exit codes: 0 done (an empty ledger included, and a backfill in which some sessions could
 * not be profiled, which it lists), 2 used wrongly.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { projectContext, projectRoots } from '../../lib/projectRoot.mjs';
import { sessionFiles } from '../../lib/transcripts.mjs';
import { addToLedger, ledgerFile } from './ledgerFile.mjs';
import { backfillCandidates, byCommand, entryFor, isDay, parseLedger, reportable, since, SPLIT_MIN_SESSIONS, splitAt } from './ledgerLib.mjs';

const PROFILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'profile', 'profile.mjs');

function die(msg) {
  console.error(`session-retro ledger: ${msg}`);
  process.exit(2);
}

const PLAIN = '(opened by a plain message)';
const fmtK = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));
const fmtDur = (ms) => {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m}m` : `${(m / 60).toFixed(1)}h`;
};
const fmtShare = (r) => (r === null || r === undefined ? '-' : `${Math.round(r * 100)}%`);
const fmtPct = (r) => (r === null || r === undefined ? '-' : `${r > 0 ? '+' : ''}${Math.round(r * 100)}%`);
const day = (iso) => iso.slice(0, 10);

function parseArgs(argv) {
  const opts = { days: null, minSessions: 1, command: undefined, split: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const num = () => {
      const v = Number(argv[++i]);
      if (!Number.isInteger(v) || v < 1) die(`${a} takes a whole number of at least 1`);
      return v;
    };
    if (a === '--days') opts.days = num();
    else if (a === '--min-sessions') opts.minSessions = num();
    else if (a === '--command') {
      const v = argv[++i];
      if (!v) die('--command takes a command name, or none');
      opts.command = v === 'none' ? null : v.startsWith('/') ? v : `/${v}`;
    } else if (a === '--split') {
      const v = argv[++i];
      if (!isDay(v)) die('--split takes a day as YYYY-MM-DD');
      opts.split = v;
    } else if (a === '--json') opts.json = true;
    else die(`unknown argument "${a}" (--help for the usage)`);
  }
  if (opts.split && opts.command === undefined) die('--split compares the sessions of one command: give --command <name> too');
  if (opts.split && opts.command === null) die('--split compares the sessions of one slash command; sessions opened by a plain message share no one job');
  return opts;
}

/** `backfill`: profiles the earlier sessions not in the ledger and adds them. */
function backfill(argv) {
  let days = 30;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--days') die(`unknown argument "${argv[i]}" for backfill (--days <n>)`);
    days = Number(argv[++i]);
    if (!Number.isInteger(days) || days < 1) die('--days takes a whole number of at least 1');
  }
  const ctx = projectContext(process.cwd(), process.env);
  const path = ledgerFile(ctx);
  const inLedger = new Set((existsSync(path) ? parseLedger(readFileSync(path, 'utf8')) : []).map((e) => e.session));
  const sessions = sessionFiles(ctx.transcriptDirs.filter((d) => existsSync(d))).map((s) => ({ id: s.id, mtimeMs: s.stat.mtimeMs }));
  const ids = backfillCandidates(sessions, { inLedger, current: process.env.CLAUDE_CODE_SESSION_ID ?? null, days });
  const env = { ...process.env };
  delete env.SESSION_RETRO_SESSION_ID;
  delete env.EVAL_SESSION_RETRO_SESSION_ID;
  const roots = projectRoots(ctx);
  const failed = [];
  let added = 0;
  mkdirSync(ctx.userStateDir, { recursive: true });
  ids.forEach((id, i) => {
    process.stderr.write(`session-retro ledger backfill: ${i + 1}/${ids.length} ${id}\n`);
    const r = spawnSync(process.execPath, [PROFILE, '--session', id], { cwd: process.cwd(), env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) {
      failed.push({ id, reason: (r.stderr || r.error?.message || `exit ${r.status}`).trim().split('\n')[0] });
      return;
    }
    const profile = JSON.parse(readFileSync(join(tmpdir(), 'session-retro', `${id}.json`), 'utf8'));
    // the watcher may have written the session's line meanwhile: its line is kept
    if (addToLedger(path, entryFor(profile, { roots, backfill: true }), { replace: false })) added++;
  });
  console.log(`Added ${added} session(s) from the last ${days} days to the session ledger (${path}), which held ${inLedger.size} before.`);
  for (const f of failed) console.log(`Not profiled: ${f.id}: ${f.reason}`);
}

if (process.argv[2] === 'backfill') {
  backfill(process.argv.slice(3));
  process.exit(0);
}

const opts = parseArgs(process.argv.slice(2));
const ctx = projectContext(process.cwd(), process.env);
const path = ledgerFile(ctx);
let entries = reportable(existsSync(path) ? parseLedger(readFileSync(path, 'utf8')) : []);
if (opts.days !== null) entries = since(entries, opts.days);

if (opts.command !== undefined) {
  const sessions = entries.filter((e) => (e.command ?? null) === opts.command);
  const split = opts.split ? splitAt(sessions, opts.split) : null;
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ledger: path, command: opts.command, sessions, ...(split ? { split } : {}) }, null, 1)}\n`);
  } else {
    console.log(`# ${opts.command ?? PLAIN}: ${sessions.length} session(s), oldest first`);
    if (sessions.length) {
      console.log('carried = the part of the cost that sent again the context each agent had built since its first call (- for a line written before the ledger kept it)');
      console.log('commits = git commits made during the run of the command; stopped = the call you stopped, how far into the run (- for a line written before the ledger kept them)');
      console.log('ended       cost    carried  active  wait    instructions  signals  commits  session  stopped');
      for (const e of sessions) {
        const signals = [...new Set(e.signals.map((s) => s.kind))].join(',') || '-';
        const stopped = !('stop' in e) ? '-' : e.stop ? `at +${fmtDur(e.stop.afterMs ?? 0)}: ${e.stop.tool ?? 'a reply'}${e.stop.question ? ` "${e.stop.question.length > 70 ? `${e.stop.question.slice(0, 69)}…` : e.stop.question}"` : ''}` : 'not stopped';
        console.log(
          `${day(e.endedAt)}  ${fmtK(e.cost).padStart(6)}  ${(Number.isFinite(e.carried) ? fmtK(e.carried) : '-').padStart(7)}  ${fmtDur(e.activeMs).padStart(6)}  ${fmtDur(e.userWaitMs).padStart(6)}  ${fmtK(e.instructionChars).padStart(12)}  ${signals.padEnd(7)}  ${String(e.commits ?? '-').padStart(7)}  ${e.session}  ${stopped}`,
        );
      }
    }
    if (split) {
      const side = (s) => (s.sessions ? `${s.sessions} session(s), median cost ${fmtK(s.medianCost)}, median active ${fmtDur(s.medianActiveMs)}` : 'no sessions');
      console.log('');
      console.log(`## Split at ${split.day} (UTC)`);
      console.log(`before:        ${side(split.before)}`);
      console.log(`on or after:   ${side(split.after)}`);
      console.log(
        split.change
          ? `change:        cost ${fmtPct(split.change.cost)}, active ${fmtPct(split.change.active)}`
          : `change:        - (each side needs at least ${SPLIT_MIN_SESSIONS} sessions)`,
      );
    }
  }
  process.exit(0);
}

const commands = byCommand(entries, { minSessions: opts.minSessions });
if (opts.json) {
  process.stdout.write(`${JSON.stringify({ ledger: path, sessions: entries.length, commands }, null, 1)}\n`);
  process.exit(0);
}
if (!entries.length) {
  console.log(`The session ledger has no sessions${opts.days !== null ? ` from the last ${opts.days} days` : ''} yet (${path}).`);
  console.log('The session watcher adds a line when a session of this project ends; `session-retro ledger backfill` adds the earlier ones.');
  process.exit(0);
}
console.log(`# Session ledger: ${entries.length} session(s), ${day(entries[0].endedAt)} to ${day(entries.at(-1).endedAt)}`);
console.log('Sessions grouped by the slash command that opened them, most costly in total first. Cost in input-token');
console.log('equivalents; active = wall time minus waiting on you; carried = the share of the cost that sent again the context');
console.log('each agent had built since its first call; change = median of the latest third of sessions against the earliest.');
console.log('');
console.log('sessions  med.cost  med.active  med.wait  carried  change cost  change active  first       last        command');
for (const c of commands) {
  console.log(
    `${String(c.sessions).padStart(8)}  ${fmtK(c.medianCost).padStart(8)}  ${fmtDur(c.medianActiveMs).padStart(10)}  ${fmtDur(c.medianWaitMs).padStart(8)}  ${fmtShare(c.carriedShare).padStart(7)}  ` +
      `${fmtPct(c.trend?.cost).padStart(11)}  ${fmtPct(c.trend?.active).padStart(13)}  ${day(c.first)}  ${day(c.last)}  ${c.command ?? PLAIN}`,
  );
}
