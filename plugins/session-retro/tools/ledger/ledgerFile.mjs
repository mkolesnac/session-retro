/**
 * The session ledger's file for a project, as the watcher writes it and `session-retro
 * ledger` reads it: `ledger.jsonl` in the project's user state folder (lib/projectRoot.mjs,
 * userStateDir), one per Claude Code configuration folder.
 *
 * Before user state was kept per configuration folder, every folder wrote the default
 * folder's ledger, `~/.cache/session-retro/<project slug>/ledger.jsonl`. So the first time
 * another configuration folder's ledger is asked for, it is made once from that shared one:
 * the lines whose session has its transcript in this folder's transcripts, as they were
 * written (a quiet session's line included, which keeps a backfill from adding the session).
 * A backfill could not rebuild them: it reads only the transcripts still on disk, and loses
 * what the watcher knew (a note kept, a session quiet). The shared ledger is left as it is:
 * it is the default folder's. The new file is created exclusively, so a watcher writing at
 * the same moment is never overwritten, and a migration that keeps nothing still leaves an
 * empty file, so it never runs again.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { userStateDir } from '../../lib/projectRoot.mjs';
import { hasTranscript } from '../../lib/transcripts.mjs';
import { LEDGER_FILE, migratedLedger } from './ledgerLib.mjs';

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
