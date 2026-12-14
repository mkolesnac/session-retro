#!/usr/bin/env node
/**
 * session-retro watch -- the session watcher: profiles each session of the project when it
 * ends, for free, and at the start of the next one shows a note about a session that looks
 * worth a retro. The plugin's hooks (hooks/hooks.json) call it; nobody types it.
 *
 * Usage:
 *   session-retro watch session-end      the SessionEnd hook: reads the hook's JSON on stdin,
 *                                        starts `check` in the background and returns at once
 *   session-retro watch check --session <id>
 *                                        profiles the session (`session-retro profile --session`),
 *                                        adds its line to the session ledger, and keeps a note
 *                                        when it shows avoidable work
 *   session-retro watch session-start    the SessionStart hook: prints the notes not yet shown,
 *                                        as the hook's JSON output, and marks them shown
 *   session-retro watch quiet            no note for the session it runs in (the one Claude Code
 *                                        names in CLAUDE_CODE_SESSION_ID): /session-retro:quiet
 *
 * Off switches: the plugin option `watch` (plugin.json `userConfig`, a row in Claude Code's
 * /config; the hooks see it as CLAUDE_PLUGIN_OPTION_WATCH) set to false turns both hooks off
 * for the user, in every project. `quiet` turns the watcher off for one session: it leaves a
 * marker that `session-end` finds and removes, so that session is never profiled.
 *
 * A session is worth a retro only on a signal of avoidable work (tools/watch/watchLib.mjs:
 * the same outside source fetched by several agents, a subagent started again, an agent whose
 * cache expired while it waited on agents it started, a failing call or an error repeated, a
 * throwaway script or an outside input that earlier sessions also made); a session that ran
 * the retro is skipped. The SessionEnd hook has 1.5 seconds before
 * Claude Code stops waiting, so the profile runs in a process of its own, detached.
 *
 * Every profiled session, noted or not, gets one line in the session ledger,
 * `~/.cache/session-retro/<project slug>/ledger.jsonl` (tools/ledger/ledgerLib.mjs): what it
 * cost, how long it took and waited on the user, the command that opened it, the instruction
 * files it loaded and what the watcher found. A session skipped by `quiet` gets only a line
 * that says so (`quiet: true`), which keeps `session-retro ledger backfill` from adding it.
 *
 * Notes are user state, under `~/.cache/session-retro/<project slug>/watch/` (under
 * `~/.cache/session-retro/configs/<config slug>/<project slug>/watch/` for a CLAUDE_CONFIG_DIR
 * other than ~/.claude: lib/projectRoot.mjs):
 *   notes/<session>.json   a session worth a retro, not yet shown
 *   quiet/<session>        a session that asked for no note (removed when it ends)
 *   log                    what `check` did, one line per session, and any failure
 * A session that starts with no person to read it (`claude -p`, a scheduled job) shows no
 * note and leaves them all in place: shown there, a note would be used up unseen.
 * A note is shown once, at most three at a time, never to the session it is about, and
 * dropped unshown after 14 days, or when the session's transcript is not in the transcripts
 * the starting session reads (another configuration folder's, or deleted). Sessions with the
 * same first message and the same findings, such as a nightly job's, are shown as one note.
 *
 * The project is the one the hook's `cwd` is in. A worktree removed before the session
 * ended leaves a `cwd` that no longer exists: the nearest folder above it that does is used.
 *
 * Exit codes: 0 always for the hooks (a watcher's failure never reaches the session; it goes
 * to the log), 1 `check` could not profile, 2 used wrongly.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { projectContext, projectRoots } from '../../lib/projectRoot.mjs';
import { hasTranscript } from '../../lib/transcripts.mjs';
import { ledgerFile } from '../ledger/ledgerFile.mjs';
import { entryFor, ledgerLine, quietEntry } from '../ledger/ledgerLib.mjs';
import { isSessionId } from '../profile/sessionLib.mjs';
import { isUnattended, noteFor, notesToShow, startMessage, watchIsOff } from './watchLib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROFILE = join(HERE, '..', 'profile', 'profile.mjs');

function die(msg, code = 2) {
  console.error(`session-retro watch: ${msg}`);
  process.exit(code);
}

/** The nearest existing folder at or above `dir`. */
function existingDir(dir) {
  let d = dir;
  while (d && !existsSync(d) && dirname(d) !== d) d = dirname(d);
  return existsSync(d) ? d : process.cwd();
}

function readStdin() {
  try {
    const text = readFileSync(0, 'utf8');
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

const watchDir = (ctx) => join(ctx.userStateDir, 'watch');

function log(ctx, line) {
  try {
    mkdirSync(watchDir(ctx), { recursive: true });
    appendFileSync(join(watchDir(ctx), 'log'), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // the log is a convenience; a watcher never fails a session over it
  }
}

function sessionEnd() {
  if (watchIsOff(process.env)) return;
  const input = readStdin();
  if (!isSessionId(input.session_id)) return;
  const cwd = existingDir(input.cwd ?? process.cwd());
  const marker = join(watchDir(projectContext(cwd, process.env)), 'quiet', input.session_id);
  if (existsSync(marker)) {
    rmSync(marker, { force: true });
    const ctx = projectContext(cwd, process.env);
    mkdirSync(ctx.userStateDir, { recursive: true });
    appendFileSync(ledgerFile(ctx), ledgerLine(quietEntry(input.session_id)));
    return;
  }
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'check', '--session', input.session_id], {
    cwd,
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
}

function check(args) {
  if (args[0] !== '--session' || !isSessionId(args[1]) || args.length !== 2) die('usage: session-retro watch check --session <id>');
  const session = args[1];
  const ctx = projectContext(process.cwd(), process.env);
  const env = { ...process.env };
  delete env.SESSION_RETRO_SESSION_ID;
  delete env.EVAL_SESSION_RETRO_SESSION_ID;
  const r = spawnSync(process.execPath, [PROFILE, '--session', session], { cwd: process.cwd(), env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    log(ctx, `${session} not profiled: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim().split('\n')[0]}`);
    process.exit(1);
  }
  const profile = JSON.parse(readFileSync(join(tmpdir(), 'session-retro', `${session}.json`), 'utf8'));
  const note = noteFor(profile);
  log(ctx, `${session} ${note ? `noted: ${note.signals.map((s) => s.kind).join(', ')}` : 'nothing to note'}`);
  mkdirSync(ctx.userStateDir, { recursive: true });
  appendFileSync(ledgerFile(ctx), ledgerLine(entryFor(profile, { endedAt: Date.now(), noted: Boolean(note), roots: projectRoots(ctx) })));
  if (!note) return;
  mkdirSync(join(watchDir(ctx), 'notes'), { recursive: true });
  writeFileSync(join(watchDir(ctx), 'notes', `${session}.json`), `${JSON.stringify(note, null, 1)}\n`);
}

function sessionStart() {
  if (watchIsOff(process.env) || isUnattended(process.env)) return;
  const input = readStdin();
  const ctx = projectContext(existingDir(input.cwd ?? process.cwd()), process.env);
  const dir = join(watchDir(ctx), 'notes');
  if (!existsSync(dir)) return;
  const notes = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      notes.push({ ...JSON.parse(readFileSync(join(dir, f), 'utf8')), file: join(dir, f) });
    } catch {
      rmSync(join(dir, f), { force: true });
    }
  }
  const { show, drop } = notesToShow(notes, { current: input.session_id ?? null, visible: (id) => hasTranscript(ctx.transcriptDirs, id) });
  for (const n of [...show.flatMap((s) => [s, ...s.older]), ...drop]) rmSync(n.file, { force: true });
  const message = startMessage(show);
  if (message) process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** `quiet`: the session this runs in gets no note. */
function quiet(args) {
  if (args.length) die('quiet takes no arguments: it marks the session it runs in');
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  if (!isSessionId(session)) die('CLAUDE_CODE_SESSION_ID is not set: run this from inside a Claude Code session', 1);
  const ctx = projectContext(process.cwd(), process.env);
  mkdirSync(join(watchDir(ctx), 'quiet'), { recursive: true });
  writeFileSync(join(watchDir(ctx), 'quiet', session), `${new Date().toISOString()}\n`);
  console.log(`session ${session} gets no note from the session watcher when it ends.`);
  if (watchIsOff(process.env)) console.log('(the plugin option watch is off, so the watcher is off everywhere anyway.)');
}

const [command, ...args] = process.argv.slice(2);
if (command === 'check') check(args);
else if (command === 'quiet') quiet(args);
else if (command === 'session-end' || command === 'session-start') {
  if (args.length) die(`${command} takes no arguments: it reads the hook's JSON on stdin`);
  try {
    (command === 'session-end' ? sessionEnd : sessionStart)();
  } catch (err) {
    try {
      log(projectContext(process.cwd(), process.env), `${command} failed: ${err?.message ?? err}`);
    } catch {
      // nowhere to log: stay silent
    }
  }
  process.exit(0);
} else die(`unknown subcommand "${command ?? ''}" (session-end, check, session-start, quiet)`);
