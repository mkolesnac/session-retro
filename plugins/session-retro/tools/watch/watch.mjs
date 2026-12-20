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
 *
 * Off switch: the plugin option `watch` (plugin.json `userConfig`, a row in Claude Code's
 * /config; the hooks see it as CLAUDE_PLUGIN_OPTION_WATCH) set to false turns both hooks off
 * for the user, in every project.
 *
 * A session is worth a retro only on a signal of avoidable work (tools/watch/watchLib.mjs:
 * the same outside source fetched by several agents, a subagent started again, a check started
 * again whose runs returned the report of the run before after edits they do not name, an agent whose
 * cache expired while it waited on agents it started, a failing call or an error repeated, a
 * throwaway script or an outside input that earlier sessions also made); a session that ran
 * the retro is skipped. The SessionEnd hook has 1.5 seconds before
 * Claude Code stops waiting, so the profile runs in a process of its own, detached.
 *
 * When a session ends, `check` also runs the lint (`session-retro lint`, tools/lint/): a
 * certain broken name in the project's instructions, commands, skills or hooks that was not
 * shown before is shown at the next start, once, beside the notes. One that is fixed is
 * forgotten, so it is shown again if it breaks again. Unsure names are never shown.
 *
 * Every profiled session, noted or not, gets one line in the session ledger (a session that
 * ends again, resumed, has its line replaced),
 * `~/.cache/session-retro/<project slug>/ledger.jsonl` (tools/ledger/ledgerLib.mjs): what it
 * cost, how long it took and waited on the user, the command that opened it, the instruction
 * files it loaded and what the watcher found.
 *
 * `/clear` ends one session and starts another: `session-end` keeps a line for the session it
 * ended, and `session-start` one for the session it started, in `watch/clears.jsonl`, so that
 * `session-retro profile --previous` in the new session finds the old one
 * (tools/profile/previousLib.mjs). Both hooks also keep the worktree they run in, when it is
 * not the main tree, so its sessions are still found once it is removed (lib/projectRoot.mjs).
 *
 * Notes are user state, under `~/.cache/session-retro/<project slug>/watch/` (under
 * `~/.cache/session-retro/configs/<config slug>/<project slug>/watch/` for a CLAUDE_CONFIG_DIR
 * other than ~/.claude: lib/projectRoot.mjs):
 *   notes/<session>.json   a session worth a retro, not yet shown
 *   broken.json            the lint's certain broken names not yet shown
 *   broken-shown.json      the broken names shown already, still broken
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

import { projectContext, projectRoots, rememberWorktree } from '../../lib/projectRoot.mjs';
import { hasTranscript } from '../../lib/transcripts.mjs';
import { addToLedger, ledgerFile } from '../ledger/ledgerFile.mjs';
import { entryFor } from '../ledger/ledgerLib.mjs';
import { clearLine, keptClears, parseClears } from '../profile/previousLib.mjs';
import { isSessionId } from '../profile/sessionLib.mjs';
import { lintProject } from '../lint/lintProject.mjs';
import { brokenKey, isUnattended, newBrokenNames, noteFor, notesToShow, startMessage, watchIsOff } from './watchLib.mjs';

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
const clearsFile = (ctx) => join(watchDir(ctx), 'clears.jsonl');
const brokenFile = (ctx) => join(watchDir(ctx), 'broken.json');
const brokenShownFile = (ctx) => join(watchDir(ctx), 'broken-shown.json');

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Lints the project (`session-retro lint`) and keeps its certain broken names not shown before
 * in `broken.json`, for the next start; the names shown before that are fixed now are
 * forgotten, so they are shown again if they break again. A failure goes to the log.
 */
function lintForNextStart(ctx) {
  try {
    const { broken } = lintProject(process.cwd(), process.env);
    const shown = readJson(brokenShownFile(ctx), []);
    const { fresh, keep } = newBrokenNames(broken, Array.isArray(shown) ? shown : []);
    mkdirSync(watchDir(ctx), { recursive: true });
    if (keep.length !== shown.length) writeFileSync(brokenShownFile(ctx), `${JSON.stringify(keep)}\n`);
    if (fresh.length) writeFileSync(brokenFile(ctx), `${JSON.stringify(fresh, null, 1)}\n`);
    else rmSync(brokenFile(ctx), { force: true });
    log(ctx, `lint: ${fresh.length ? `${fresh.length} new broken name(s)` : 'no new broken name'}`);
  } catch (err) {
    log(ctx, `lint failed: ${String(err?.message ?? err).split('\n')[0]}`);
  }
}

/** The broken names kept for this start, marked shown and taken out of `broken.json`. */
function takeBrokenNames(ctx) {
  const broken = readJson(brokenFile(ctx), []);
  if (!Array.isArray(broken) || !broken.length) return [];
  const shown = readJson(brokenShownFile(ctx), []);
  writeFileSync(brokenShownFile(ctx), `${JSON.stringify([...new Set([...(Array.isArray(shown) ? shown : []), ...broken.map(brokenKey)])])}\n`);
  rmSync(brokenFile(ctx), { force: true });
  return broken;
}

/** One line of `clears.jsonl`: `session` ended by a /clear, or started by one. */
function recordClear(ctx, event, session) {
  mkdirSync(watchDir(ctx), { recursive: true });
  appendFileSync(clearsFile(ctx), clearLine(event, session, Date.now()));
}

/** Drops the lines of `clears.jsonl` too old to link two sessions. */
function pruneClears(ctx) {
  if (!existsSync(clearsFile(ctx))) return;
  const all = parseClears(readFileSync(clearsFile(ctx), 'utf8'));
  const kept = keptClears(all, Date.now());
  if (kept.length < all.length) writeFileSync(clearsFile(ctx), kept.map((c) => clearLine(c.event, c.session, c.at)).join(''));
}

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
  // Written here, not by `check`: the session the /clear starts may look for it at once.
  const ctx = projectContext(cwd, process.env);
  rememberWorktree(ctx);
  if (input.reason === 'clear') recordClear(ctx, 'end', input.session_id);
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
  lintForNextStart(ctx);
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
  addToLedger(ledgerFile(ctx), entryFor(profile, { endedAt: Date.now(), noted: Boolean(note), roots: projectRoots(ctx) }));
  if (!note) return;
  mkdirSync(join(watchDir(ctx), 'notes'), { recursive: true });
  writeFileSync(join(watchDir(ctx), 'notes', `${session}.json`), `${JSON.stringify(note, null, 1)}\n`);
}

function sessionStart() {
  if (watchIsOff(process.env)) return;
  const input = readStdin();
  const ctx = projectContext(existingDir(input.cwd ?? process.cwd()), process.env);
  rememberWorktree(ctx);
  if (input.source === 'clear' && isSessionId(input.session_id)) recordClear(ctx, 'start', input.session_id);
  pruneClears(ctx);
  if (isUnattended(process.env)) return;
  const dir = join(watchDir(ctx), 'notes');
  const notes = [];
  for (const f of existsSync(dir) ? readdirSync(dir) : []) {
    if (!f.endsWith('.json')) continue;
    try {
      notes.push({ ...JSON.parse(readFileSync(join(dir, f), 'utf8')), file: join(dir, f) });
    } catch {
      rmSync(join(dir, f), { force: true });
    }
  }
  const { show, drop } = notesToShow(notes, { current: input.session_id ?? null, visible: (id) => hasTranscript(ctx.transcriptDirs, id) });
  for (const n of [...show.flatMap((s) => [s, ...s.older]), ...drop]) rmSync(n.file, { force: true });
  const message = startMessage(show, takeBrokenNames(ctx));
  if (message) process.stdout.write(`${JSON.stringify(message)}\n`);
}

const [command, ...args] = process.argv.slice(2);
if (command === 'check') check(args);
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
} else die(`unknown subcommand "${command ?? ''}" (session-end, check, session-start)`);
