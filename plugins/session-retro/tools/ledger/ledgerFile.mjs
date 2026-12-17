/**
 * The session ledger's file for a project, as the watcher writes it and `session-retro
 * ledger` reads it: `ledger.jsonl` in the project's user state folder (lib/projectRoot.mjs,
 * userStateDir), one per Claude Code configuration folder.
 *
 * Before user state was kept per configuration folder, every folder wrote the default
 * folder's ledger, `~/.cache/session-retro/<project slug>/ledger.jsonl`. So the first time
 * another configuration folder's ledger is asked for, it is made once from that shared one:
 * the lines whose session has its transcript in this folder's transcripts, as they were
 * written. A backfill could not rebuild them: it reads only the transcripts still on disk,
 * and loses what the watcher knew (a note kept). The shared ledger is left as it is:
 * it is the default folder's. The new file is created exclusively, so a watcher writing at
 * the same moment is never overwritten, and a migration that keeps nothing still leaves an
 * empty file, so it never runs again.
 *
 * A line is written with `addToLedger`, never appended: a resumed session ends again, and its
 * new line replaces the earlier one. Sessions often end at the same moment (several windows
 * closed, a `/resume` that ends the session it leaves), so the read and the write are done
 * under a lock file beside the ledger, and the new text goes to a temporary file renamed over
 * the ledger, so a reader never sees half of it.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { userStateDir } from '../../lib/projectRoot.mjs';
import { hasTranscript } from '../../lib/transcripts.mjs';
import { LEDGER_FILE, migratedLedger, withEntry } from './ledgerLib.mjs';

/** The ledger's path for `ctx` (projectContext), made from the shared ledger the first time. */
export function ledgerFile(ctx, home = homedir()) {
  const path = join(ctx.userStateDir, LEDGER_FILE);
  const shared = join(userStateDir(ctx.projectSlug, {}, home), LEDGER_FILE);
  if (path === shared || existsSync(path) || !existsSync(shared)) return path;
  const text = migratedLedger(readFileSync(shared, 'utf8'), (id) => hasTranscript(ctx.transcriptDirs, id));
  mkdirSync(ctx.userStateDir, { recursive: true });
  try {
    writeFileSync(path, text, { flag: 'wx' });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }
  return path;
}

/** A lock older than this was left by a writer that died holding it. */
const STALE_LOCK_MS = 10e3;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Runs `f` holding the lock file `lock`, waiting for another writer to let it go. */
function withLock(lock, f) {
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmSync(lock, { force: true });
      } catch {
        // let go between the open and the stat: try again
      }
      pause(10 + Math.random() * 20);
    }
  }
  try {
    return f();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * Writes `entry` into the ledger at `path` (ledgerLib.mjs, withEntry): the session's line
 * replaced, or with `replace: false` added only if the session has none. True when written.
 */
export function addToLedger(path, entry, { replace = true } = {}) {
  return withLock(`${path}.lock`, () => {
    const text = withEntry(existsSync(path) ? readFileSync(path, 'utf8') : '', entry, { replace });
    if (text === null) return false;
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, path);
    return true;
  });
}
