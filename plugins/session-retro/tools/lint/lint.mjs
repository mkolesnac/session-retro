#!/usr/bin/env node
/**
 * session-retro lint -- the names the project's texts give Claude that point at nothing, and
 * the load every session carries before it does any work. It reads the texts Claude Code gives
 * a session (every CLAUDE.md and what it imports, the commands, skills and agents under
 * `.claude/`, the hooks in `.claude/settings.json`, the retro instructions file), calls no
 * model, and costs nothing to run.
 *
 * Usage:
 *   session-retro lint [--unsure] [--json]
 *
 *   --unsure   also list the names not found that nothing shows renamed or deleted (a file a
 *              run writes, a path named from another folder): not findings
 *   --json     { root, git, broken, unlisted, load } as data, every broken name with
 *              `certain` true or false
 *
 * A broken name is certain when the evidence leaves no doubt:
 *   path, link       a file or folder the text names that git's history renamed (the new name
 *                    is given) or deleted, unless the line is about that change or git ignores
 *                    the path
 *   package script   `npm run x`, `npm test` and the like, where the package.json it runs in (a
 *                    `cd` or a flag names it) has no such script, or no package.json in the
 *                    project has it and one has a close name
 *   import           a CLAUDE.md `@path` import whose file does not exist
 *   hook             a hook in .claude/settings.json whose project script is missing or not
 *                    executable
 *   slash command    `/name` where the project's command or skill of that name was renamed or
 *                    deleted
 * It also lists the project's skills the model may start that the latest sessions' skill
 * listings left out, and, as sizes and not findings, each always-loaded instruction file with
 * its imports, the skill listing and the agents' descriptions, with how many of the last 30
 * days' sessions in the session ledger loaded each file.
 *
 * Outside git, every name not found counts as unsure. The session watcher runs the lint when a
 * session ends and shows a new certain broken name at the next start, once.
 *
 * Exit codes: 0 whatever it finds · 1 it could not lint · 2 used wrongly.
 */
import { report } from './lintLib.mjs';
import { lintProject } from './lintProject.mjs';

const args = process.argv.slice(2);
const flags = new Set(['--unsure', '--json']);
const unknown = args.filter((a) => !flags.has(a));
if (unknown.length) {
  console.error(`session-retro lint: unknown argument "${unknown[0]}" (usage: session-retro lint [--unsure] [--json])`);
  process.exit(2);
}
let result;
try {
  result = lintProject(process.cwd(), process.env);
} catch (err) {
  console.error(`session-retro lint: ${err?.message ?? err}`);
  process.exit(1);
}
if (args.includes('--json')) process.stdout.write(`${JSON.stringify(result, null, 1)}\n`);
else process.stdout.write(`${report(result, { unsure: args.includes('--unsure') })}\n`);
