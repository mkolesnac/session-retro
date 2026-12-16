#!/usr/bin/env node
/**
 * Cold readings of symbol sheets: each sheet goes to its own `claude -p` call that has the
 * question, the picture and the Read tool alone, so the reader knows nothing of the session
 * that drew it.
 *
 *   node scripts/cold-read.mjs [--out-dir <dir>] <label>=<sheet.png> [<label>=<sheet.png>...]
 *
 * Each sheet has a reader of its own: one that saw two would guess the second from the first.
 * The answer is written to <label>.reading.md. Prints a line per sheet, then the cost.
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const QUESTION = `You are looking at symbols from a map you have never seen. Open the picture. For each
symbol, from left to right, say in a few words what you take it to mark on the map. Say so when
you cannot tell.`;

const args = process.argv.slice(2);
const outAt = args.indexOf('--out-dir');
const outDir = outAt < 0 ? null : args.splice(outAt, 2)[1];
const sheets = args.map((a) => ({ label: a.slice(0, a.indexOf('=')), picture: resolve(a.slice(a.indexOf('=') + 1)) }));

let costUsd = 0;

/** One reading, started outside the repository so no CLAUDE.md is read in. */
function read({ picture }) {
  return new Promise((done) => {
    const child = spawn(
      'claude',
      [
        '-p',
        '--model', 'claude-opus-5-5',
        '--system-prompt', QUESTION,
        '--tools', 'Read',
        '--allowedTools', 'Read',
        '--add-dir', dirname(picture),
        '--setting-sources', '',
        '--no-session-persistence',
        '--output-format', 'json',
      ],
      { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'inherit'] },
    );
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('close', () => {
      try {
        const reply = JSON.parse(out);
        costUsd += reply.total_cost_usd ?? 0;
        done(reply.is_error ? null : reply.result);
      } catch {
        done(null);
      }
    });
    child.stdin.end(`The picture: ${picture}`);
  });
}

const answers = await Promise.all(sheets.map(read));
sheets.forEach(({ label, picture }, i) => {
  const path = join(outDir ?? dirname(picture), `${label}.reading.md`);
  if (answers[i]) writeFileSync(path, `${answers[i]}\n`);
  console.log(`${label}: ${answers[i] ? path : 'FAILED'}`);
});
const failed = answers.filter((a) => !a).length;
console.log(`${sheets.length} reading(s), ${failed} failed · $${costUsd.toFixed(2)} at API list prices`);
process.exit(failed ? 1 : 0);
