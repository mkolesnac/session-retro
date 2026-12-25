#!/usr/bin/env node
/**
 * The hook that evals/stage.mjs adds to the copy of the plugin an eval run tests. A `tool_used` grader
 * on Edit cannot see a Bash script that writes to a project file, and the file's text at the end
 * of the run cannot show one that was changed and put back. This can: a file written again has a
 * new modification time or a new inode, whatever its text.
 *
 *   SessionStart      notes every file the case's scaffold wrote, and writes `.file-watch`: "watching"
 *   any later event   adds a line "changed <path>" for each of those files that was written, replaced
 *                     or deleted since, once
 *
 * A grader wants `.file-watch` to hold "watching" and nothing else, so a run in which this hook
 * did not run (a case started without evals/run.sh) fails it too. A new file is not a change: only the scaffold's files are watched.
 * It prints nothing, so the run never sees it, and always exits 0.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RECORD = '.file-watch';
/** Not the project's: the transcripts under study, and what tools keep for themselves. */
const LEFT_OUT = new Set(['.transcripts', '.git', '.session-retro', 'node_modules', RECORD]);

/** `{ <path>: <what tells one writing of the file from the next> }` for every file under `root`. */
export function filesNow(root, dir = '') {
  const out = {};
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (dir === '' && LEFT_OUT.has(entry.name)) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, filesNow(root, rel));
    else if (entry.isFile()) {
      const s = statSync(join(root, rel), { bigint: true });
      out[rel] = `${s.ino} ${s.mtimeNs} ${s.size}`;
    }
  }
  return out;
}

function main() {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const root = process.env.CLAUDE_PROJECT_DIR || event.cwd;
  const record = join(root, RECORD);
  const kept = join(tmpdir(), 'file-watch', `${event.session_id}.json`);
  if (event.hook_event_name === 'SessionStart') {
    if (existsSync(kept)) return;
    mkdirSync(join(tmpdir(), 'file-watch'), { recursive: true });
    writeFileSync(kept, JSON.stringify(filesNow(root)));
    writeFileSync(record, 'watching\n');
    return;
  }
  const before = JSON.parse(readFileSync(kept, 'utf8'));
  const now = filesNow(root);
  const known = new Set(readFileSync(record, 'utf8').split('\n'));
  for (const [path, was] of Object.entries(before)) {
    if (now[path] !== was && !known.has(`changed ${path}`)) appendFileSync(record, `changed ${path}\n`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch {
    // A hook that fails must not show in the run; a missing record fails the grader.
  }
}
