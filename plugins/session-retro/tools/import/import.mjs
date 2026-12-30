#!/usr/bin/env node
/**
 * session-retro import -- a claude.ai project's thread, made into a transcript the profiler reads.
 *
 * The Claude of a project's cloud thread runs outside the machine its commands run on, so its
 * transcript is not there and `session-retro profile` has nothing to read. Its messages can be
 * fetched, though, by the Claude of any thread of the project, with a tool it has. This command
 * turns the answers of that tool into transcript files.
 *
 * Usage:
 *   session-retro import <file>... [--anyway]
 *
 *   <file>     an answer of `list_events`, saved as it came
 *   --anyway   write the transcript although the token counts do not add up
 *
 * How to fetch a thread (Claude does this, the person does not):
 *   1. Call `mcp__claude-code-remote__list_events` (load it with ToolSearch if it is not listed)
 *      with the thread's `session_id`, `limit` 100 and nothing else. The answer is too large for
 *      the conversation, so Claude Code saves it to a file and names the file. Do not read the
 *      file: it is large, and only this command needs it.
 *   2. Run `session-retro import <that file>`, from the project's folder. It says which call to
 *      make next, until it has the whole thread; then it names the command that profiles it.
 * A thread's own id is in `CLAUDE_CODE_REMOTE_SESSION_ID`; the others' are listed by
 * `mcp__hearthbot__list_threads`. Both start with `cse_`, and the tool wants `session_` in its
 * place. Each step sends the context of the session that fetches, so a long thread is cheapest
 * to fetch from a new one.
 *
 * What is fetched so far is kept in `import/` in the project's user state folder
 * (lib/projectRoot.mjs, userStateDir), so each call takes only the new file. The transcript goes
 * to `imported/` there, which every command reads beside Claude Code's own transcript folders.
 *
 * Every finished turn of a thread says what its calls came to in tokens. The import adds up the
 * calls it holds and compares: where they hold less than 95% of it, or more than all of it, it
 * stops, because messages are missing or their format has changed. The call that writes a
 * compaction's summary is in no message, so its context is allowed for on top.
 *
 * Not in the messages, so not in the profile: the instruction files and the list of skills the
 * thread started with, and hooks. The output tokens of a single call are an estimate: only a
 * turn's sum is known, and it is shared out by how much each call wrote.
 *
 * Exit codes: 0 done, or more to fetch; 1 the thread could not be imported; 2 used wrongly.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { importedDir, projectContext } from '../../lib/projectRoot.mjs';
import { account, addPage, parsePage, reachesStart, sessionOf, toTranscript } from './importLib.mjs';

/** The least share of the thread's tokens the messages in hand must hold, the summaries of its compactions allowed for. */
const ENOUGH = 0.95;

function die(msg, code = 1) {
  console.error(`session-retro import: ${msg}`);
  process.exit(code);
}

const args = process.argv.slice(2);
const anyway = args.includes('--anyway');
const files = args.filter((a) => a !== '--anyway');
const flag = files.find((a) => a.startsWith('-'));
if (flag) die(`unexpected argument: ${flag} (takes the saved answers of list_events, and --anyway)`, 2);
if (!files.length) die('name the file an answer of list_events was saved to (session-retro import --help says how to get one)', 2);

const pages = files.map((file) => {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    die(`${file}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
  }
  const page = parsePage(text);
  if (!page) die(`${file}: not an answer of list_events (no {"ccr": {"data": [...]}} with events in it)`);
  return page;
});
const session = pages.map(sessionOf).find(Boolean);
if (!session) die('no event in the file names its session: fetch the thread\'s newest messages first (no before_id, no after_id)');
if (pages.some((p) => (sessionOf(p) ?? session) !== session)) die('the files are of different threads: import one thread at a time');

const ctx = projectContext();
const statePath = join(ctx.userStateDir, 'import', `${session}.json`);
let state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
const known = new Set(state?.ids ?? []);
const news = pages.some((p) => p.ids.some((id) => !known.has(id)));
for (const page of [...pages].sort((a, b) => b.from - a.from)) state = addPage(state, page);
mkdirSync(dirname(statePath), { recursive: true });
writeFileSync(statePath, JSON.stringify(state));

const day = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const calls = new Set(state.events.filter((e) => e.kind === 'assistant').map((e) => e.message?.id)).size;

if (!reachesStart(state)) {
  console.log(`${calls} model calls so far, back to ${day(state.from)}.${news ? '' : ' That file added nothing new.'} The thread began earlier. Next:`);
  console.log(`1. Call mcp__claude-code-remote__list_events with the same session_id, limit 100 and before_id "${state.cursor}".`);
  console.log('   If the answer comes in the conversation and not in a file, it is the short first page: make the call again with after_id, set to the "first_id" of that answer, in place of before_id.');
  console.log('2. Run session-retro import <the file it was saved to>.');
  process.exit(0);
}

const sums = account(state.events);
const share = sums?.reported ? sums.held / sums.reported : 1;
const percent = `${(share * 100).toFixed(1)}%`;
const enough = !sums?.reported || (sums.held + sums.summaries) / sums.reported >= ENOUGH;
if ((!enough || share > 1.0001) && !anyway) {
  rmSync(statePath);
  die(`the messages hold ${percent} of the input tokens the thread says its calls came to (${sums.held} of ${sums.reported}): messages are missing, or their format has changed. Nothing was imported. Fetch the thread again from its newest messages; if the figure stays, --anyway imports it, and every figure of the profile is off by as much.`);
}

const { main, agents } = toTranscript(state.events);
const dir = importedDir(ctx.userStateDir);
const lines = (list) => `${list.map((l) => JSON.stringify(l)).join('\n')}\n`;
rmSync(join(dir, session), { recursive: true, force: true });
mkdirSync(join(dir, session, 'subagents'), { recursive: true });
writeFileSync(join(dir, `${session}.jsonl`), lines(main));
for (const a of agents) {
  writeFileSync(join(dir, session, 'subagents', `agent-${a.id}.jsonl`), lines(a.lines));
  writeFileSync(join(dir, session, 'subagents', `agent-${a.id}.meta.json`), JSON.stringify(a.meta));
}

console.log(`imported the whole thread: ${calls} model calls, ${agents.length} subagent${agents.length === 1 ? '' : 's'}, ${day(state.from)} to ${day(state.to)}.`);
console.log(sums ? `Its calls hold ${percent} of the input tokens the thread says they came to.${share < 1 && sums.compactions ? ` The rest is what writing ${sums.compactions === 1 ? 'the summary of its compaction' : `the summaries of its ${sums.compactions} compactions`} read: those calls are in no message, so not in the profile.` : ''}` : 'No turn of it has finished yet, so its token counts could not be checked.');
console.log('Not in the messages, so not in the profile: the instruction files and skills it started with, and hooks. The output tokens of a single call are an estimate.');
console.log(`Now run: session-retro profile${session === process.env.CLAUDE_CODE_SESSION_ID ? '' : ` --session ${session}`}`);
