#!/usr/bin/env node
/**
 * session-retro profile -- cost profile of a session, by default the one it runs in: the
 * evidence the retro reasons from. Reads that session's transcript and every subagent
 * transcript under it, and prints where the tokens and the time went: per-agent
 * cost, the same fact fetched by several agents, near-identical sibling briefs,
 * slow and failing calls, hook refusals, oversized tool results, and what the
 * user said along the way, which is where a mistake that reached them shows up.
 *
 * Usage:
 *   session-retro profile [--session <id> | --previous] [--top 15] [--history-days 30] [--settings <file>]
 *
 *   --session <id>       profile this session of the project instead of the one the command runs in
 *   --previous           profile the session before the one the command runs in: the one whose
 *                        `/clear` started it, else the newest other session of the project
 *   --top <n>            rows per section (default 15)
 *   --history-days <n>   days of other sessions the script-history pass reads (default 30)
 *   --settings <file>    read this settings file instead of <main tree>/session-retro.json
 *
 * The session is the one `--session` names: an earlier session of the project, such as one
 * the session watcher left a note about. Without the flag it is the one Claude Code names in
 * `CLAUDE_CODE_SESSION_ID`, which every Bash call inherits: the session that invoked it.
 * With `--previous`, it is the session before that one (`previousLib.mjs`): the one the `/clear`
 * that started it ended, as the session watcher's hooks recorded it, else the newest other
 * session of the project that ended before it began. With neither flag, a session that did
 * nothing before the retro began (the owner typed `/clear` and started the retro, the cheap
 * way to look at a long session) has nothing to profile, so it is the session before it too.
 * The report's second line says which, and why, and names the sessions that ended within 15
 * minutes before a session picked as the newest.
 * `SESSION_RETRO_SESSION_ID` (or `EVAL_SESSION_RETRO_SESSION_ID`, in an eval case) names
 * another one when the flag is absent: a test's or an eval case's fixture session. Run it
 * from the project's directory. The transcript on
 * disk is complete even after compaction, which is why the profile, not the
 * session's memory, is the evidence.
 *
 * Transcripts live in `~/.claude/projects/<slug>/`, or `$CLAUDE_CONFIG_DIR/projects/<slug>/`
 * where Claude Code's configuration folder is moved. `SESSION_RETRO_PROJECTS_DIR` (or
 * `EVAL_SESSION_RETRO_PROJECTS_DIR`, in an eval case) replaces the folder above `<slug>`.
 * `<slug>` is the session's starting directory with every non-alphanumeric character turned into `-`. A session
 * started inside a worktree has its own folder (`<slug>--claude-worktrees-<name>`),
 * so the lookup reads every folder named by the main tree's slug or by it and `--`.
 *   <session>.jsonl                          the main thread
 *   <session>/subagents/agent-<id>.jsonl     each subagent, at any depth
 *   <session>/subagents/agent-<id>.meta.json agentType, description,
 *                                            parentAgentId, spawnDepth, model
 *   <session>/subagents/workflows/<run>/     the same two files for each agent a workflow run
 *                                            started (Claude Code's Workflow tool)
 *
 * Cost is reported in input-token equivalents (`COST_WEIGHTS` in sessionLib.mjs),
 * not dollars: it ranks agents and waste against each other, which is all a retro
 * needs.
 *
 * A command that calls a model on its own (a `claude -p` process, an API request) leaves nothing
 * of it in the session's transcripts, so that cost is in no agent's row. Where the command printed it, the report lists
 * it by program, in the dollars it printed.
 *
 * It lists the checks run again: each brief an agent started twice or more, and for each run
 * after the first, its report against the run before's (the same, or how its count of "fail"
 * words moved), what that agent edited in between, under the Markdown heading each edit falls
 * in the file now, and whether the run's report names it. A check that returns the report of
 * the run before, after an edit its report never names, may have had nothing new to find; the
 * JSON profile's `rechecks` holds every row.
 *
 * It follows the run's longest chain (`timelineLib.mjs`): back from the main thread's end
 * through the agent that ended last, then the one that ended last before that one started, over
 * the agents that started none of their own, so the chain crosses every level and parent, and
 * an agent that ran beside it, however long, is not on it. Each row gives the agent's start,
 * time, its share of the run time (the wall time without the waits on the user in which nothing
 * ran, and without the time the run stood still), the gap before it (with the agents beside the chain that ran in it), and what it read
 * of what the one before it made: a file only that one made, only files both write, or none
 * seen. A run's hours sit in those waits, which the token ranking cannot show: a parent that
 * waits on each agent in turn makes the run as long as their times added up, where agents that
 * need nothing of each other could have run at the same time. The JSON profile's `chain` holds
 * every row.
 *
 * It lists how long the user waited before each question the run asked them: from what they last
 * gave it (their message, or the answer to the question before) to the question, with the agents
 * the question waited on. A run that asks for a choice after two hours is slow for the person
 * long before it ends, and its longest chain, over the whole run, does not show that. The JSON
 * profile's `questionWaits` holds every row.
 *
 * Time in which the run stood still is in no figure of the run time, the chain or those waits:
 * stretches of five minutes or more in which no transcript got a line, though the run did not wait
 * on the user and no tool call accounts for it (a computer that slept, a service that was down).
 * The report's head gives their total, and the JSON profile's `stalls` each one.
 *
 * It lists the instructions and docs the agents loaded (`loadsLib.mjs`): each instruction file,
 * skill, command text and markdown file the run did not write itself, with what sending it on
 * every later call cost. A small file loaded by every agent, or a large one an orchestrator keeps for the whole
 * run, is no large call and no repeat, so no other section shows it. Whether a text was used is
 * not measured: a rule that is followed leaves no sign. The JSON profile's
 * `agents[].instructions` holds every row.
 *
 * It shows what each agent read before its work began (`openingLib.mjs`): how many calls the
 * reading took and how long, what sending the context again on each of them cost, and what the
 * later calls paid to carry what was loaded. Each of those reads is fast and none is a repeat,
 * so no other section shows the stretch, though a command's agents open the same way on every
 * run. The JSON profile's `agents[].opening` holds the rest.
 *
 * A run resumed after an interruption spans several sessions. When the invoking
 * session is listed in a run manifest (a file matched by the settings'
 * `runManifests` globs, whose `sessions` array lists the run's sessions) the run's
 * other sessions are loaded too, each main thread as a depth-0 agent `main@<id>`
 * with its subagents under it, so the profile covers the whole run.
 *
 * It also ranks the committed tools (a tracked script under the settings'
 * `scriptDirs`, or an installed plugin's tool) by the wall time every session of
 * the last `--history-days` waited on them (a slow tool costs minutes and almost no
 * tokens, so the token ranking never shows it), lists the outside pages and services
 * a committed tool was pointed at in three or more sessions (output made afresh each
 * time that a store could keep), and compares the throwaway scripts the session wrote
 * (scratchpad and /tmp files, inline `node -e` / heredoc bodies) with every other
 * session's of the last `--history-days`, and with the project's committed scripts:
 * the repetition one session cannot see on its own (`scriptHistoryLib.mjs`). It lists the
 * calls that failed on a name that does not exist (an unknown command, a missing script)
 * while a text the session was given names it, with the earlier sessions where the same
 * name failed: a stale text costs each session two turns, and only the count shows it. It lists
 * the sessions of the last `--history-days` that the slash command which opened this one also
 * opened, each with its cost, its commits and how its run ended (the call the person stopped,
 * and what they typed next): runs stopped at the same step, with nothing kept, show only across
 * sessions. That pass
 * caches what each transcript wrote in
 * `script-history-cache.json` in the project's user state folder (lib/projectRoot.mjs,
 * userStateDir), so only the first run
 * reads the whole history.
 *
 * The text report is sized for a model's context (a few hundred lines at most). The
 * full profile (every call with its input, result size, duration and error text) is
 * written to `<os tmpdir>/session-retro/<session>.json` for drilling in; its path is
 * the report's last line.
 *
 * A thread of a claude.ai project has no transcript on the machine its commands run on. There the
 * command fails with the steps to fetch the thread's messages, which `session-retro import`
 * makes into a transcript this one reads.
 *
 * Exit codes: 0 done, 1 the profile could not be made (no session id, no transcript, no
 * session before this one, an invalid settings file), 2 used wrongly (an unknown flag, a
 * `--session` that is not an id, `--session` with `--previous`).
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { loadConfig } from '../../lib/config.mjs';
import { RetroError } from '../../lib/errors.mjs';
import { expandGlob } from '../../lib/glob.mjs';
import { installedDispatchers } from '../../lib/plugins.mjs';
import { projectRoots } from '../../lib/projectRoot.mjs';
import { allTranscripts, readLines, sessionFiles as listSessionFiles, subagentFiles } from '../../lib/transcripts.mjs';
import { parseClears, previousSession, retroFirst, transcriptSpan } from './previousLib.mjs';
import { loadsByFile, loadsOf, pluginFile } from './loadsLib.mjs';
import { findStalls, longestChain, overlap, questionWaits, runTime, writtenFiles } from './timelineLib.mjs';
import {
  briefOverlap,
  commandLine,
  callKey,
  commitsOf,
  findErrorLoops,
  findChecksRunAgain,
  findRepeatedErrors,
  findRepeats,
  headingIn,
  isCommit,
  isSessionId,
  modelCallsOutside,
  profileTranscript,
  parseLine,
  resultText,
  runEnd,
  selectRun,
  sessionToProfile,
  toolTotals,
  transcriptUsage,
} from './sessionLib.mjs';
import {
  addSkillUse,
  calledName,
  errorNamesCall,
  commandRuns,
  committedRunsOf,
  committedScriptOf,
  externalTargetsOf,
  extractScripts,
  failedNameHistory,
  historyCacheKey,
  idleSkills,
  isMissingName,
  matchScriptHistory,
  skillHome,
  pathTokens,
  projectRelative,
  repeatedExternalInputs,
  scriptFingerprint,
  scriptTimeTable,
  scriptTokens,
} from './scriptHistoryLib.mjs';

function die(msg, code = 1) {
  console.error(`session-retro profile: ${msg}`);
  process.exit(code);
}

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (['--session', '--top', '--history-days', '--settings'].includes(t)) {
      if (argv[i + 1] === undefined) die(`${t} needs a value`, 2);
      a[t.slice(2)] = argv[++i];
    } else if (t === '--previous') a.previous = true;
    else die(`unexpected argument: ${t} (takes --session <id> or --previous, --top <n>, --history-days <n>, --settings <file>)`, 2);
  }
  if (a.session !== undefined && !isSessionId(a.session)) die(`--session ${a.session}: not a session id (letters, digits and dashes)`, 2);
  if (a.session !== undefined && a.previous) die('--session and --previous each name the session to profile: give one', 2);
  return a;
}

/** The project this run is about: its folders, transcripts and settings (set in main). */
let project;

const sessionFiles = () => listSessionFiles(project.transcriptDirs);

const fmtK = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));
const fmtDur = (ms) => {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m}m` : `${(m / 60).toFixed(1)}h`;
};
const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The first and last kilobytes of a file: enough for `transcriptSpan`, whatever its size. */
function headAndTail(path, size) {
  const fd = openSync(path, 'r');
  try {
    const read = (at, n) => {
      const buf = Buffer.alloc(n);
      return buf.toString('utf8', 0, readSync(fd, buf, 0, n, at));
    };
    const head = read(0, Math.min(size, 256 * 1024));
    return { head, tail: size <= 256 * 1024 ? head : read(size - 64 * 1024, 64 * 1024) };
  } finally {
    closeSync(fd);
  }
}

/** The session before `current` (`previousSession`), with the project's sessions by id. */
function findPrevious(current) {
  const file = join(project.userStateDir, 'watch', 'clears.jsonl');
  const clears = existsSync(file) ? parseClears(readFileSync(file, 'utf8')) : [];
  const sessions = sessionFiles().map((f) => {
    const { head, tail } = headAndTail(f.path, f.stat.size);
    const span = transcriptSpan(head, tail);
    return { id: f.id, ...span, lastAt: span.lastAt ?? f.stat.mtimeMs };
  });
  const found = previousSession({ current, clears, sessions });
  return found && { ...found, sessions: new Map(sessions.map((x) => [x.id, x])) };
}

/** The report's line on which session came before this one, and why it is the one profiled. */
function previousLine(p, auto) {
  const when = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const first = (id) => {
    const t = p.sessions.get(id)?.firstPrompt;
    return t ? `first message "${clip(commandLine(t) ?? t, 80)}"` : 'no message';
  };
  const head = auto ? 'previous session, profiled because this session did nothing before the retro began' : 'previous session';
  if (p.how === 'clear') return `${head}: the one the /clear that started this session ended, at ${when(p.at)}; ${first(p.session)}`;
  const close = p.close.map((id) => `${id} (ended ${when(p.sessions.get(id).lastAt)}, ${first(id)})`);
  return `${head}: no /clear links one to this session, so this is the newest other session of the project, ended ${when(p.at)}; ${first(p.session)}${close.length ? `. Also ended within 15 minutes before it: ${close.join('; ')}` : ''}`;
}

/**
 * What to do about a session with no transcript, where it runs in the cloud: a claude.ai
 * project's thread has none on the machine its commands run on, but its messages can be fetched
 * and imported (tools/import/import.mjs). Empty anywhere else.
 */
function howToFetch(sessionId) {
  const remote = process.env.CLAUDE_CODE_REMOTE === 'true' && process.env.CLAUDE_CODE_REMOTE_SESSION_ID;
  if (!remote) return '';
  const own = sessionId === process.env.CLAUDE_CODE_SESSION_ID;
  return `
This session runs in the cloud. The Claude of a claude.ai project's thread runs outside this machine, so its transcript is not here, but its messages can be fetched. Do that now, then profile:
1. Call mcp__claude-code-remote__list_events (load it with ToolSearch if it is not listed) with session_id ${own ? `"${remote.replace(/^cse_/, 'session_')}" (this thread)` : 'of the thread'}, limit 100 and nothing else. The answer is saved to a file: do not read it.
2. Run session-retro import <that file>. It names the next call, until it has the whole thread, and then the command that profiles it.
To profile another thread of the project, use its id: mcp__hearthbot__list_threads lists them, and "cse_" at the start becomes "session_".
Where that tool does not exist, this session cannot be profiled: say so and stop.`;
}

function loadSession(sessionId) {
  const session = sessionFiles().find((f) => f.id === sessionId);
  if (!session) die(`no transcript for session ${sessionId} in ${project.transcriptDirs.length ? project.transcriptDirs.join(', ') : `any folder named ${project.projectSlug} or ${project.projectSlug}-- under the projects folder`}${howToFetch(sessionId)}`);

  const agents = [];
  const main = profileTranscript(readLines(session.path), { loads: true });
  agents.push({ id: 'main', label: 'main thread', depth: 0, parent: null, agentType: 'main', ...main });

  for (const { path, id, workflow } of subagentFiles(session)) {
    const metaPath = path.replace(/\.jsonl$/, '.meta.json');
    const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : {};
    agents.push({
      id,
      label: meta.description ?? id,
      depth: meta.spawnDepth ?? 1,
      parent: meta.parentAgentId ?? 'main',
      agentType: meta.agentType ?? '?',
      spawnToolUseId: meta.toolUseId ?? null,
      ...(workflow ? { workflow } : {}),
      ...profileTranscript(readLines(path), { loads: true }),
    });
  }

  // What each subagent's final report cost its parent: the Agent call's result size.
  const callById = new Map();
  for (const a of agents) for (const c of a.calls) callById.set(c.id, c);
  for (const a of agents) {
    const spawn = a.spawnToolUseId ? callById.get(a.spawnToolUseId) : null;
    a.reportChars = spawn?.resultChars ?? null;
    a.briefChars = a.firstPrompt?.length ?? 0;
  }
  return { session, agents };
}

// ── A run spanning several sessions ──────────────────────────────────────────

/**
 * The run manifest listing this session among others, or null: every file the settings'
 * `runManifests` globs match under the main tree, the newest that lists this session
 * with at least one other (`selectRun`).
 */
function runSpanning(sessionId) {
  const manifests = [];
  for (const pattern of project.runManifests) {
    for (const rel of expandGlob(project.mainTree, pattern)) {
      try {
        const path = join(project.mainTree, rel);
        const parsed = JSON.parse(readFileSync(path, 'utf8'));
        manifests.push({ path: rel, mtimeMs: statSync(path).mtimeMs, sessions: parsed?.sessions });
      } catch {
        // unreadable or not JSON: not a manifest
      }
    }
  }
  return selectRun(manifests, sessionId);
}

/** Appends another session of the run: its main thread becomes `main@<id>`, its subagents hang under it, each marked with its `session`. */
function addRunSession(data, otherId) {
  if (!sessionFiles().some((f) => f.id === otherId)) return false;
  const other = loadSession(otherId);
  const mainId = `main@${otherId.slice(0, 8)}`;
  for (const a of other.agents) {
    if (a.id === 'main') data.agents.push({ ...a, session: otherId, id: mainId, label: `main thread of earlier session ${otherId.slice(0, 8)}` });
    else data.agents.push({ ...a, session: otherId, parent: a.parent === 'main' ? mainId : a.parent });
  }
  return true;
}

// ── Throwaway scripts across sessions ────────────────────────────────────────

/** What `committedScriptOf` and the path tokens know of this project. */
function projectKnowledge() {
  const roots = projectRoots(project);
  return { roots, scriptDirs: project.scriptDirs, dispatchers: installedDispatchers() };
}

/**
 * The scripts every transcript wrote, from a cache keyed by path, size and
 * mtime: a finished session's transcript never changes, so only the first
 * run reads the whole history. Tokens are cached, bodies are not.
 */
function scriptHistory(days, known) {
  const cachePath = join(project.userStateDir, 'script-history-cache.json');
  // Keyed on the code that makes an entry (the fingerprints, and the runs' ends sessionLib reads)
  // and on what decides a committed tool, so a change to either rebuilds the cache.
  const CACHE_KEY = historyCacheKey({
    source: Buffer.concat([readFileSync(new URL('./scriptHistoryLib.mjs', import.meta.url)), readFileSync(new URL('./sessionLib.mjs', import.meta.url))]),
    scriptDirs: known.scriptDirs,
    dispatchers: known.dispatchers,
    mainTree: project.mainTree,
  });
  let cache = { version: CACHE_KEY, files: {} };
  try {
    const c = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (c.version === CACHE_KEY) cache = c;
  } catch {
    // first run, or an unreadable cache: rebuild
  }
  const since = Date.now() - days * 864e5;
  const files = {};
  const scripts = [];
  const scriptCalls = [];
  const skillUse = [];
  const failedNames = [];
  const sessions = new Map(); // session → { session, cost, commits, run }: what it cost and how its command's run ended
  const commitTimes = new Map(); // session → when each of its commits was made
  const pathOpts = { trackedDirs: project.trackedDirs, roots: known.roots };
  for (const t of allTranscripts(project.transcriptDirs)) {
    // Other live sessions add and remove transcripts while this runs.
    let st;
    let lines;
    try {
      st = statSync(t.path);
      if (st.mtimeMs < since) continue;
      lines = cache.files[t.path]?.size === st.size && cache.files[t.path]?.mtimeMs === st.mtimeMs ? null : readLines(t.path);
    } catch {
      continue;
    }
    let entry = cache.files[t.path];
    if (lines) {
      const found = [];
      // Bash calls that run a committed tool, timed from the call to its result.
      const started = new Map();
      const timed = [];
      const bashNames = new Map(); // tool_use id → { name, command }: the name the Bash call ran, and its whole command
      const failed = [];
      const commitIds = new Set(); // Bash calls that run `git commit`
      const commits = []; // when each made its commit
      const skills = { listed: {}, invoked: [], typed: [] };
      for (const line of lines) {
        if (line.includes('"skill_listing"') || line.includes('"Skill"') || line.includes('command-name')) addSkillUse(skills, parseLine(line));
        const isUse = line.includes('"tool_use"');
        if (!isUse && !line.includes('"tool_result"')) continue;
        const o = parseLine(line);
        const ts = o?.timestamp ? Date.parse(o.timestamp) : null;
        for (const block of Array.isArray(o?.message?.content) ? o.message.content : []) {
          if (block?.type === 'tool_use') {
            for (const s of extractScripts(block)) {
              const f = scriptFingerprint(s.body, s.name);
              found.push({ name: s.name, kind: s.kind, ts, tokens: [...f.tokens], paths: f.paths });
            }
            const script = block.name === 'Bash' ? committedScriptOf(block.input?.command, known) : null;
            if (script && Number.isFinite(ts)) started.set(block.id, { script, ts, targets: externalTargetsOf(block.input?.command) });
            const name = block.name === 'Bash' ? calledName(block.input?.command) : null;
            if (name) bashNames.set(block.id, { name, command: block.input?.command });
            if (block.name === 'Bash' && isCommit(block.input?.command) && Number.isFinite(ts)) commitIds.add(block.id);
          } else if (block?.type === 'tool_result' && block.is_error && bashNames.has(block.tool_use_id)) {
            // The same rule as for this session's calls (sessionLib's profileTranscript).
            const { name, command } = bashNames.get(block.tool_use_id);
            const error = resultText(block.content);
            if (isMissingName(error) && errorNamesCall(command, error, name)) failed.push({ name, ts: Number.isFinite(ts) ? ts : null });
          }
          if (block?.type === 'tool_result' && commitIds.has(block.tool_use_id) && !block.is_error && Number.isFinite(ts)) commits.push(ts);
          if (block?.type === 'tool_result' && started.has(block.tool_use_id) && Number.isFinite(ts)) {
            const s = started.get(block.tool_use_id);
            timed.push({ script: s.script, ts: s.ts, ms: Math.max(ts - s.ts, 0), targets: s.targets });
            started.delete(block.tool_use_id);
          }
        }
      }
      // A main thread's run of the command that opened it, and its cost, from its profile; a subagent's cost alone.
      const main = t.agent === 'main' ? profileTranscript(lines) : null;
      const spent = main ?? transcriptUsage(lines);
      entry = {
        size: st.size,
        mtimeMs: st.mtimeMs,
        scripts: found,
        scriptCalls: timed,
        skills,
        failedNames: failed,
        cost: spent.cost,
        carried: spent.carried,
        commits,
        ...(main ? { run: runEnd(main) } : {}),
      };
    }
    files[t.path] = entry;
    // The path tokens depend on the project's tracked folders as they are now, so they are resolved on every run.
    for (const s of entry.scripts) scripts.push({ ...s, session: t.session, agent: t.agent, path: t.path, tokens: new Set([...s.tokens, ...pathTokens(s.paths, pathOpts)]) });
    for (const c of entry.scriptCalls ?? []) if (c.ts >= since) scriptCalls.push({ ...c, session: t.session });
    if (entry.skills) skillUse.push({ session: t.session, ...entry.skills });
    for (const f of entry.failedNames ?? []) failedNames.push({ ...f, session: t.session });
    const row = sessions.get(t.session) ?? { session: t.session, cost: 0, carried: 0, commits: 0, run: null };
    row.cost += entry.cost ?? 0;
    row.carried += entry.carried ?? 0;
    if (t.agent === 'main') row.run = entry.run ?? null;
    sessions.set(t.session, row);
    commitTimes.set(t.session, [...(commitTimes.get(t.session) ?? []), ...(entry.commits ?? [])]);
  }
  // The commits made during the run of the command that opened the session.
  for (const row of sessions.values()) {
    const from = row.run?.at ?? -Infinity;
    const until = row.run?.until ?? Infinity;
    row.commits = (commitTimes.get(row.session) ?? []).filter((ts) => ts >= from && ts < until).length;
  }
  mkdirSync(project.userStateDir, { recursive: true });
  writeFileSync(cachePath, JSON.stringify({ version: CACHE_KEY, files }));
  return { scripts, scriptCalls, skillUse, failedNames, sessions: [...sessions.values()] };
}

/** The project's committed scripts (tracked, under `scriptDirs`), the shared tools a throwaway one may duplicate. */
function committedScripts(known) {
  const dirs = project.scriptDirs.map((d) => `${d}/`);
  return project.trackedFiles
    .filter((p) => dirs.some((d) => p.startsWith(d)) && /\.(?:mjs|cjs|js|ts|py|sh|sql)$/.test(p) && !/\.test\.|__tests__|fixtures?\//.test(p))
    .map((p) => {
      try {
        return { path: p, tokens: scriptTokens(readFileSync(join(project.projectRoot, p), 'utf8'), p, { trackedDirs: project.trackedDirs, roots: known.roots }) };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/**
 * `current` is this session's row for the sessions of its command (`commandRuns`), made from its
 * profile: `{ session, cost, carried, commits, run }`.
 */
function scriptHistoryReport(sessionIds, days, current) {
  const known = projectKnowledge();
  const { scripts: all, scriptCalls, skillUse, failedNames, sessions } = scriptHistory(days, known);
  const mine = all.filter((s) => sessionIds.has(s.session));
  const history = all.filter((s) => !sessionIds.has(s.session));
  const committed = committedScripts(known);
  const groups = matchScriptHistory(mine, history, committed);
  const timeTable = scriptTimeTable(scriptCalls, sessionIds);
  const externalRepeats = repeatedExternalInputs(scriptCalls, sessionIds);
  // Where each idle skill lives: only the project's own can be changed from the project.
  const holds = (claudeDir, n) => existsSync(join(claudeDir, 'skills', n, 'SKILL.md')) || existsSync(join(claudeDir, 'commands', `${n}.md`));
  const has = {
    project: (n) => [project.projectRoot, project.mainTree].some((root) => holds(join(root, '.claude'), n)),
    user: (n) => holds(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), n),
  };
  const skills = idleSkills(skillUse);
  for (const s of skills.idle) s.home = skillHome(s.name, has);
  return {
    days,
    historySessions: new Set(history.map((h) => h.session)).size,
    historyScripts: history.length,
    currentScripts: mine.length,
    groups,
    timeTable,
    externalRepeats,
    skills,
    failedNames: failedNameHistory(failedNames, sessionIds),
    commandRuns: commandRuns(current, sessions.filter((s) => !sessionIds.has(s.session))),
  };
}

function report({ session, agents }, top, scripts, { run = null, known = null, outside = [], rechecks = [], stalls = [] } = {}) {
  const out = [];
  const say = (s = '') => out.push(s);
  const total = agents.reduce((s, a) => s + a.cost, 0);
  const pct = (x) => `${total ? Math.round((100 * x) / total) : 0}%`;
  const main = agents[0];
  const subs = agents.slice(1);
  const first = Math.min(...agents.map((a) => a.firstTs ?? Infinity));
  const last = Math.max(...agents.map((a) => a.lastTs ?? -Infinity));
  const label = new Map(agents.map((a) => [a.id, a.id === 'main' ? 'main' : `${a.id.slice(0, 7)} „${clip(a.label, 40)}"`]));
  const day = (ts) => (ts ? new Date(ts).toISOString().slice(0, 10) : '?');

  say(`# Session ${session.id}`);
  if (run) say(`run ${run.path} spans ${run.sessions.length} sessions; ${run.loaded.length} earlier one(s) are included as main@<id> (wall time includes the gaps between them)`);
  const time = runTime(agents, stalls);
  say(`wall ${fmtDur(last - first)} · cost ${fmtK(total)} input-eq tokens · main ${pct(main.cost)} · subagents ${subs.length} (${pct(total - main.cost)})`);
  say(`run time ${fmtDur(time.runMs)}: the wall time without ${fmtDur(time.waitMs)} in which nothing ran and the session waited on the user${main.betweenTurnsMs ? ' or, between its turns, on the next message' : ''}${stalls.length ? `, and without ${fmtDur(time.stallMs)} in which it stood still (next line)` : ''}; a minute saved is a share of this, as a token saved is a share of the cost`);
  if (stalls.length) {
    const longest = [...stalls].sort((a, b) => b[1] - b[0] - (a[1] - a[0]));
    say(`stood still for ${fmtDur(time.stallMs)} in ${stalls.length} stretch${stalls.length === 1 ? '' : 'es'} (${longest.slice(0, 5).map(([from, to]) => `${fmtDur(to - from)} at +${fmtDur(from - first)}`).join(', ')}${stalls.length > 5 ? ', …' : ''}): no agent wrote a line, the run was not waiting on the user, and no tool call accounts for it. A computer that slept, a connection or service that was down, a usage limit, or a permission prompt nobody answered: the transcripts do not say which. It is in no figure of the run time, the chain or the waits below`);
  }
  const byDepth = new Map();
  for (const a of subs) byDepth.set(a.depth, (byDepth.get(a.depth) ?? 0) + 1);
  const inWorkflow = subs.filter((a) => a.workflow);
  const runs = new Set(inWorkflow.map((a) => a.workflow)).size;
  const fromWorkflows = inWorkflow.length ? ` · ${inWorkflow.length} of them started by ${runs} workflow run${runs === 1 ? '' : 's'}` : '';
  say(`subagents by depth: ${[...byDepth.entries()].sort().map(([d, n]) => `d${d}=${n}`).join(' ') || 'none'}${fromWorkflows} · compactions ${agents.reduce((s, a) => s + a.compactions, 0)} · models ${[...new Set(agents.flatMap((a) => a.models))].join(', ')}`);
  const u = agents.reduce(
    (s, a) => {
      for (const k of Object.keys(s)) s[k] += a.usage[k];
      return s;
    },
    { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 },
  );
  say(`usage: cache read ${fmtK(u.cacheRead)} · cache write ${fmtK(u.cacheWrite5m + u.cacheWrite1h)} · uncached in ${fmtK(u.input)} · output ${fmtK(u.output)}`);
  say(`main thread: ${main.turns} turns · mean context ${fmtK(main.meanContext)} · max ${fmtK(main.maxContext)} · carried ${fmtK(main.carried)}`);

  const outsideUsd = outside.reduce((n, r) => n + r.usd, 0);
  if (outside.length) say(`not in that cost: $${outsideUsd.toFixed(2)} of model calls that commands made on their own (below)`);
  say('\n## Agents by cost');
  say('share  cost   turns  meanCtx  wall   calls  loaded  brief  report  depth  agent');
  say('(loaded = tool-result chars pulled into that agent\'s context; cost ≈ turns × meanCtx, so both levers show here)');
  for (const a of [...agents].sort((x, y) => y.cost - x.cost).slice(0, top)) {
    say(
      `${pct(a.cost).padStart(4)}  ${fmtK(a.cost).padStart(5)}  ${String(a.turns).padStart(5)}  ${fmtK(a.meanContext).padStart(7)}  ` +
        `${fmtDur(a.wallMs).padStart(5)}  ${String(a.calls.length).padStart(5)}  ${fmtK(a.calls.reduce((n, c) => n + (c.resultChars ?? 0), 0)).padStart(6)}  ${fmtK(a.briefChars).padStart(5)}  ` +
        `${a.reportChars === null ? '    -' : fmtK(a.reportChars).padStart(6)}  ${String(a.depth).padStart(5)}  ${a.id === 'main' ? 'main' : `${a.id.slice(0, 7)} [${a.agentType}] ${clip(a.label, 60)}`}`,
    );
  }

  // The run's elapsed time, by what it waited on: the token ranking cannot show that a run
  // waited on its agents one at a time, however little each cost, or that a long agent
  // beside them was never what it waited on.
  const chain = longestChain(agents, 'main', { stalls });
  const work = chain.rows.reduce((n, r) => n + r.durationMs, 0);
  const shown = work >= 10 * 60e3;
  say(`\n## The run's longest chain: what it waited on, one agent after another (${shown ? chain.onChain : 0})`);
  if (!shown) say('none: the run waited on its agents for less than ten minutes in all');
  else {
    const sum = (b) => chain.rows.filter((r) => r.before === b).reduce((n, r) => n + r.durationMs, 0);
    say(`${chain.onChain} agents over the run's ${fmtDur(chain.spanMs)}, their own time adding up to ${fmtDur(work)}; ${chain.beside} more ran beside the chain. On it, agents after one they read nothing of: ${fmtDur(sum('none seen'))}`);
    say("The chain: back from the run's end, the agent that ended last, then the one that ended last before it started, and so on, over agents that started none of their own, at any depth and under any parent. An agent beside the chain ended after the next one on it started, so the run did not wait on it, however long it ran. share = the agent's time over the run time, as the share above is its cost over the session's. by = the agent that started it. gap = from the end of the one above (or the run's start) to its start: a parent's own work, a wait on the user, or agents beside the chain (named under it). before = what it read of what the one above made, leaving out files it writes too (a stylesheet each adds to): reads (those files), none seen (no such reading, which does not show it needed nothing: a brief or a script can carry what an earlier agent made). Which agents could have run at the same time is read in their briefs, the scripts they ran and the text that ordered them");
    const at = (ts) => `+${fmtDur(ts - first)}`;
    const short = (a) => clip(a.label ?? a.id, 34);
    say(`share   start   time    gap  ${'agent'.padEnd(52)}  ${'by'.padEnd(34)}  before`);
    const limit = Math.max(40, top);
    for (const r of chain.rows.slice(0, limit)) {
      const names = (list) => clip(list.map((f) => f.split('/').pop()).join(', '), 40);
      const what = r.before === 'reads' ? `reads ${names(r.reads)}` : (r.before ?? '—');
      const by = agents.find((x) => x.id === r.agent.parent);
      say(`${`${time.runMs ? Math.round((100 * r.durationMs) / time.runMs) : 0}%`.padStart(4)}  ${at(r.startTs).padStart(6)}  ${fmtDur(r.durationMs).padStart(5)}  ${fmtDur(r.gapMs).padStart(5)}  ${clip(label.get(r.agent.id), 52).padEnd(52)}  ${(by ? short(by) : '—').padEnd(34)}  ${what}`);
      if (r.during.length) say(`  ${' '.repeat(23)}in the gap, beside the chain: ${r.during.slice(0, 3).map((d) => `${clip(d.label ?? d.id, 40)} (${at(d.firstTs)} to ${at(d.lastTs)})`).join('; ')}${r.during.length > 3 ? `; ${r.during.length - 3} more` : ''}`);
    }
    if (chain.rows.length > limit) say(`… ${chain.rows.length - limit} more in the JSON profile (chain)`);
  }

  // What the person sat through before each question: their wait starts at what they last gave the
  // run, so a choice asked for late shows here, whatever the length of the run around it.
  const asked = questionWaits(agents, stalls);
  if (asked.length) {
    const waited = asked.reduce((n, q) => n + q.waitMs, 0);
    say(`\n## How long the user waited before each question (${asked.length}, ${fmtDur(waited)} together, ${time.runMs ? Math.round((100 * waited) / time.runMs) : 0}% of the run time)`);
    say("wait = from what the user last gave the run (a message, or the answer to the question above) to the question. answered = how long they took. Under a wait of five minutes or more, what it was made of, longest first: the agents the question waited on one after another, and `main` for the rest (the main thread's own work, and that of agents that start others). An agent beside them did not hold the question up. What the question used of that work is read in its text, its options and the files it shows");
    say('  asked   wait  answered  question');
    const long = [...asked].sort((a, b) => b.waitMs - a.waitMs).slice(0, top);
    for (const q of asked.filter((x) => long.includes(x))) {
      say(`${`+${fmtDur(q.askedAt - first)}`.padStart(7)}  ${fmtDur(q.waitMs).padStart(5)}  ${(q.answerMs === null ? '—' : fmtDur(q.answerMs)).padStart(8)}  "${clip(q.question, 110)}"${q.more ? ` and ${q.more} more` : ''}`);
      if (q.waitMs < 5 * 60e3) continue;
      const parts = [...q.chain.map((r) => ({ ms: r.durationMs, name: label.get(r.agent.id) })), { ms: q.ownMs, name: 'main' }].filter((x) => x.ms >= 60e3).sort((a, b) => b.ms - a.ms);
      for (const x of parts.slice(0, 8)) say(`${' '.repeat(9)}${fmtDur(x.ms).padStart(5)}  ${x.name}`);
      if (parts.length > 8) say(`${' '.repeat(9)}… ${parts.length - 8} more in the JSON profile (questionWaits)`);
    }
    if (asked.length > top) say(`… ${asked.length - top} shorter waits in the JSON profile (questionWaits)`);
  }

  // What each agent read before its work began: many fast reads, none a repeat, so no other
  // section shows the stretch, though a command's agents open the same way on every run.
  const openings = agents.filter((a) => a.opening?.turns >= 5 && a.opening.tokens >= 10_000 && a.opening.later >= 5).sort((x, y) => y.opening.carried + y.opening.resent - x.opening.carried - x.opening.resent);
  say(`\n## Read before the work began (${openings.length} agent${openings.length === 1 ? '' : 's'} with 5 or more reading calls first)`);
  if (!openings.length) say('none');
  else {
    say('time = the reading calls, one after another · resent = what those after the first paid to send the context again, which reads sharing one turn do not · carried = what the later calls paid to send again what was loaded (each file\'s own cost: "Instructions and docs the agents loaded")');
    say(' time  calls  files  loaded  resent  carried  later calls  agent');
    for (const a of openings.slice(0, top)) {
      const o = a.opening;
      say(`${fmtDur(o.ms).padStart(5)}  ${String(o.turns).padStart(5)}  ${String(o.files.length).padStart(5)}  ${fmtK(o.tokens).padStart(6)}  ${fmtK(o.resent).padStart(6)}  ${`${fmtK(o.carried)} ${pct(o.carried)}`.padStart(8)}  ${String(o.later).padStart(11)}  ${label.get(a.id)}`);
      say(`        ${clip(o.files.map((f) => f.split('/').pop()).join(', '), 150)}`);
    }
    if (openings.length > top) say(`… ${openings.length - top} more in the JSON profile (agents[].opening)`);
  }

  // A command that starts a model of its own (a `claude -p` process, an API request) leaves
  // nothing of it in the session's transcripts: its cost is in no agent's row, and what it printed is the only trace of it.
  if (outside.length) {
    say(`\n## Model calls outside the transcripts, by what their commands printed (${outside.reduce((n, r) => n + r.calls, 0)} commands, $${outsideUsd.toFixed(2)})`);
    say('in no figure above; one command may make several calls: its printed line says how many');
    say('  total  commands   time  program');
    for (const r of outside.slice(0, top)) {
      say(`${`$${r.usd.toFixed(2)}`.padStart(7)}  ${String(r.calls).padStart(8)}  ${fmtDur(r.ms).padStart(5)}  ${r.program}`);
      say(`         cheapest: ${clip(r.least.line, 140)}`);
      if (r.calls > 1) say(`         dearest:  ${clip(r.most.line, 140)}`);
    }
    if (outside.length > top) say(`… ${outside.length - top} more in the JSON profile (outside)`);
  }

  // Same description spawned more than once — a rerun, or a stage fanned out with no partition.
  // Grouped on the exact description: numbered workers of one stage (T01...T19) are distinct
  // agents, and collapsing their digits would report a 19-worker fan-out as 19 reruns.
  // A workflow's agents are left out: their label comes from its script, where a loop or a
  // panel of judges gives several agents one label on purpose.
  const byDesc = new Map();
  for (const a of subs.filter((s) => !s.workflow)) {
    const k = a.label.toLowerCase().trim();
    const g = byDesc.get(k) ?? { label: a.label, n: 0, cost: 0 };
    g.n++;
    g.cost += a.cost;
    byDesc.set(k, g);
  }
  const reruns = [...byDesc.values()].filter((g) => g.n > 1).sort((x, y) => y.cost - x.cost).slice(0, top);
  if (reruns.length) {
    say('\n## Subagent descriptions spawned more than once');
    for (const g of reruns) say(`${String(g.n).padStart(3)}×  ${fmtK(g.cost).padStart(6)}  ${clip(g.label, 90)}`);
  }

  // The same brief started again by one agent, with what was edited before each run and
  // whether the run's report shows it: a check that returns the report of the run before,
  // after an edit its report does not name, may have had nothing new to find.
  const again = rechecks.flatMap((g) => g.again);
  const same = again.filter((r) => r.sameReport);
  say(`\n## Checks run again: one brief started again by the agent that started it (${rechecks.length} brief${rechecks.length === 1 ? '' : 's'}, ${again.length} runs again${again.length ? `, ${same.length} with the report of the run before, ${fmtK(again.reduce((n, r) => n + r.cost, 0))}, ${pct(again.reduce((n, r) => n + r.cost, 0))} of cost` : ''})`);
  if (!rechecks.length) say('none');
  else {
    say('report = against the run before: the same, or its count of "fail" words before → after · edited = what the agent that started them edited (Edit, Write, MultiEdit, NotebookEdit) since the run before, under its heading in the file now · named = whether the run\'s report names that edit: its section, the file only, or no');
    const rel = (file) => {
      const cwd = agents.find((a) => a.id === 'main')?.cwd;
      return cwd && String(file).startsWith(`${cwd}/`) ? String(file).slice(cwd.length + 1) : String(file);
    };
    for (const g of rechecks.slice(0, top)) {
      say(`"${clip(g.label ?? g.brief, 60)}" from ${label.get(g.parent) ?? g.parent}: ${g.runs} runs, ${fmtK(g.cost)} — brief: ${clip(g.brief, 110)}`);
      for (const r of g.again.slice(0, 12)) {
        const rep = r.sameReport === null ? 'no report' : r.sameReport ? 'same report' : `report differs, fail ${r.fails[0]} → ${r.fails[1]}`;
        const ed = r.edited.length ? r.edited.map((e) => `${rel(e.file)}${e.section ? ` › ${clip(e.section, 40)}` : ''} (named: ${e.named})`).join('; ') : 'nothing';
        say(`  run ${String(r.run).padStart(2)}  +${fmtDur((r.at ?? first) - first).padStart(5)}  ${fmtK(r.cost).padStart(5)}  ${rep}  · edited ${ed}`);
      }
      if (g.again.length > 12) say(`  … ${g.again.length - 12} more in the JSON profile (rechecks)`);
    }
    if (rechecks.length > top) say(`… ${rechecks.length - top} more in the JSON profile (rechecks)`);
  }

  // Siblings briefed near-identically: the usual start of overlapping verification. A workflow
  // run's agents are siblings of each other only, so a large run does not push the agents the
  // main thread started past the limit on a group's size.
  const siblings = new Map();
  for (const a of subs) {
    const group = a.workflow ?? a.parent;
    const list = siblings.get(group) ?? [];
    list.push(a);
    siblings.set(group, list);
  }
  const pairs = [];
  for (const list of siblings.values()) {
    if (list.length < 2 || list.length > 80) continue;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const o = briefOverlap(list[i].firstPrompt ?? '', list[j].firstPrompt ?? '');
        if (o >= 0.4) pairs.push({ a: list[i], b: list[j], o });
      }
    }
  }
  if (pairs.length) {
    say('\n## Sibling briefs sharing ≥ 40 % of their text (8-word shingles)');
    say('Shared boilerplate is expected; a shared TASK means two agents were sent after the same facts.');
    for (const p of pairs.sort((x, y) => y.o - x.o).slice(0, top)) {
      say(`${Math.round(p.o * 100)}%  ${label.get(p.a.id)}  ↔  ${label.get(p.b.id)}`);
    }
  }

  // A text's cost is its size times the calls it is sent on, so neither the largest results nor
  // the repeats show a small file every agent carries, or a doc an orchestrator keeps for hours.
  // A check run again loads its files again because it ran again: that is "Checks run again", which holds
  // its whole cost, so only its first run counts here. Counted in both, it reads as a load to regroup.
  const ranAgain = new Set(rechecks.flatMap((g) => g.again.map((r) => r.agent)));
  const loaded = loadsByFile(agents.filter((a) => !ranAgain.has(a.id)), { nameOf: known.nameOf });
  const loadedCost = loaded.reduce((n, f) => n + f.cost, 0);
  say(`\n## Instructions and docs the agents loaded (${loaded.length} file${loaded.length === 1 ? '' : 's'}${loaded.length ? `, ${fmtK(loadedCost)}, ${pct(loadedCost)} of cost` : ''})`);
  if (!loaded.length) say('none');
  else {
    say('every CLAUDE.md, skill and command text attached, and every markdown file read that the run did not write itself · cost = writing the text to the cache once and sending it on every later call · this says what was loaded, not whether it was used: a rule an agent follows leaves no sign, and a document the run worked on may be among them');
    if (ranAgain.size) say(`checks run again count once, by their first run (left out: ${ranAgain.size}): why they ran again, and what that cost, is under "Checks run again"`);
    say('  cost  share  agents   chars  how             file');
    const large = loaded.filter((f) => f.cost >= total / 100).slice(0, top);
    for (const f of large) {
      say(`${fmtK(f.cost).padStart(6)}  ${pct(f.cost).padStart(5)}  ${String(f.agents.length).padStart(6)}  ${fmtK(f.chars).padStart(6)}  ${clip(f.how, 14).padEnd(14)}  ${clip(f.file, 100)}`);
      say(`        ${f.agents.slice(0, 3).map((x) => `${label.get(x.id)} ${fmtK(x.cost)}`).join(', ')}${f.agents.length > 3 ? ', …' : ''}`);
    }
    if (loaded.length > large.length) say(`… ${loaded.length - large.length} more${large.length < top ? ', each under 1% of the cost,' : ''} in the JSON profile (agents[].instructions)`);
  }

  say('\n## Tools (result chars = context loaded)');
  say('calls  errors  resultChars  time    tool');
  for (const t of toolTotals(agents).slice(0, top)) {
    say(`${String(t.calls).padStart(5)}  ${String(t.errors).padStart(6)}  ${fmtK(t.resultChars).padStart(11)}  ${fmtDur(t.durationMs).padStart(6)}  ${t.name}`);
  }

  const repeats = findRepeats(agents, { known });
  const kinds = ['web-fetch', 'web-search', 'bash-fetch', 'mcp', 'bash-pdf', 'read', 'grep', 'glob', 'bash-typecheck', 'bash-test', 'bash-sleep', 'bash-script', 'bash'];
  say('\n## Repeated work (same call across ≥ 2 agents, or ≥ 3× in one)');
  say('repeatedChars = result chars beyond the first call; agents = how many distinct agents ran it');
  for (const kind of kinds) {
    const rows = repeats.filter((r) => r.kind === kind);
    if (!rows.length) continue;
    const sumRep = rows.reduce((s, r) => s + r.repeatedChars, 0);
    say(`\n### ${kind} — ${rows.length} repeated key(s), ${fmtK(sumRep)} chars re-loaded, ${fmtDur(rows.reduce((s, r) => s + r.durationMs, 0))}`);
    for (const r of rows.slice(0, kind === 'bash' || kind === 'read' || kind === 'grep' ? Math.ceil(top / 2) : top)) {
      const who = r.agents
        .sort((x, y) => y.n - x.n)
        .slice(0, 4)
        .map((x) => `${label.get(x.id)}${x.n > 1 ? `×${x.n}` : ''}`)
        .join(', ');
      say(`${String(r.calls).padStart(3)}× / ${String(r.agentCount).padStart(2)} agents  ${fmtK(r.repeatedChars).padStart(6)}  ${clip(r.key, 110)}`);
      say(`        ${who}${r.agentCount > 4 ? ', …' : ''}`);
    }
  }

  const allCalls = agents.flatMap((a) => a.calls.map((c) => ({ ...c, agent: a.id })));
  const slow = allCalls.filter((c) => c.durationMs !== null && c.name !== 'Agent' && c.name !== 'Task').sort((x, y) => y.durationMs - x.durationMs).slice(0, top);
  if (slow.length) {
    const stood = (c) => (c.startedAt === null ? 0 : overlap(stalls, c.startedAt, c.startedAt + c.durationMs));
    say('\n## Slowest calls (excluding subagent spawns, whose time is under "The run\'s longest chain")');
    for (const c of slow) say(`${fmtDur(c.durationMs).padStart(5)}  ${c.name}  ${clip(callKey(c)?.key ?? JSON.stringify(c.input), 100)}  — ${label.get(c.agent)}${stood(c) ? ` (the run stood still for ${fmtDur(stood(c))} of it)` : ''}`);
  }

  // A wait longer than the agent's cache keeps its context: the next call writes all of it
  // again at the write price. Its cost sits in the cache-write column among ordinary growth,
  // so no other section shows it, and it recurs on every run that waits the same way.
  const rewrites = agents.flatMap((a) => a.cacheRewrites.map((r) => ({ ...r, agent: a }))).sort((x, y) => y.extra - x.extra);
  const extra = rewrites.reduce((s, r) => s + r.extra, 0);
  say(`\n## Cache rewritten after a wait longer than it lives (${rewrites.length}${rewrites.length ? `, ${fmtK(extra)} beyond warm reads, ${pct(extra)} of cost` : ''})`);
  if (!rewrites.length) say('none');
  else {
    say("life = how long the agent's cache keeps its context after its last call, from its own writes; extra = the write price paid again, minus the read it replaced");
    say(' extra  written   wait  life  depth  waited on               agent');
    const waitedOn = (r) => {
      if (r.waitedOn === 'reply') return "the user's reply";
      if (r.waitedOn === 'notice') return 'a notice';
      const n = new Map();
      for (const t of r.tools) n.set(t, (n.get(t) ?? 0) + 1);
      return [...n.entries()].map(([t, k]) => (k > 1 ? `${k}× ${t}` : t)).join(', ') || '—';
    };
    for (const r of rewrites.slice(0, top)) {
      say(`${fmtK(r.extra).padStart(6)}  ${fmtK(r.written).padStart(7)}  ${fmtDur(r.waitMs).padStart(5)}  ${r.lifetime.padStart(4)}  ${String(r.agent.depth).padStart(5)}  ${clip(waitedOn(r), 22).padEnd(22)}  ${label.get(r.agent.id)}`);
    }
    if (rewrites.length > top) say(`… ${rewrites.length - top} more in the JSON profile (agents[].cacheRewrites)`);
  }

  const big = allCalls.filter((c) => c.resultChars).sort((x, y) => y.resultChars - x.resultChars).slice(0, top);
  if (big.length) {
    say('\n## Largest tool results');
    for (const c of big) say(`${fmtK(c.resultChars).padStart(6)}  ${c.name}  ${clip(callKey(c)?.key ?? JSON.stringify(c.input), 100)}  — ${label.get(c.agent)}`);
  }

  const loops = agents.flatMap((a) => findErrorLoops(a, { known }).map((l) => ({ ...l, agent: a.id })));
  const repeatedErrors = findRepeatedErrors(agents);
  const hookBlocks = agents.reduce((s, a) => s + a.hookBlocks, 0);
  if (loops.length || repeatedErrors.length || hookBlocks) {
    say('\n## Friction');
    say(`errored calls ${allCalls.filter((c) => c.isError).length} of ${allCalls.length} · Stop/turn hook blocks ${hookBlocks}`);
    for (const l of loops.slice(0, top)) say(`same failing call ${l.n}×  ${l.kind}  ${clip(l.key, 100)}  — ${label.get(l.agent)}`);
    for (const e of repeatedErrors.slice(0, top)) say(`${String(e.n).padStart(3)}× in ${e.agentCount} agent(s)  ${clip(e.key, 220)}`);
    // The rest, so the lines add up to the total: a cause claimed for „all N"
    // errors must account for these too (query the JSON profile for them).
    const errored = allCalls.filter((c) => c.isError).length;
    const grouped = repeatedErrors.reduce((s, e) => s + e.n, 0);
    if (errored > grouped) say(`${String(errored - grouped).padStart(3)}× other errors, each a kind of its own — read them in the JSON profile`);
    for (const a of agents) for (const s of a.hookBlockSamples) say(`hook block (${label.get(a.id)}): ${clip(s, 140)}`);
  }

  // A call that failed on a name that does not exist (an unknown command, a missing script)
  // while a text the session was given names it: the text is stale, and every session that
  // follows it fails once and finds the name again. One session's share is two turns; only
  // the earlier sessions' count shows what it costs.
  const named = new Map();
  for (const c of allCalls) {
    if (!c.failedName || !c.namedIn?.length) continue;
    const g = named.get(c.failedName) ?? { name: c.failedName, n: 0, sources: new Set() };
    g.n++;
    for (const s of c.namedIn) g.sources.add(s);
    named.set(c.failedName, g);
  }
  say(`\n## Failed on a name that does not exist, named in a text the session was given (${named.size})`);
  if (!named.size) say('none');
  else {
    say(`earlier = other sessions of the last ${scripts.days} days where a call failed on the same name`);
    const earlier = new Map((scripts.failedNames ?? []).map((r) => [r.name, r]));
    for (const g of named.values()) {
      const e = earlier.get(g.name);
      say(`${String(g.n).padStart(3)}×  ${g.name}  — named in: ${[...g.sources].join(', ')}`);
      say(`        earlier: ${e ? `${e.sessions} session(s), ${day(e.firstTs)} … ${day(e.lastTs)}` : 'none'}`);
    }
  }

  // Committed scripts ranked by the wall time every session spent waiting on
  // them: minutes that cost almost no tokens, so the token ranking above never
  // shows them, and each session's own share looks small.
  const timed = scripts.timeTable.filter((r) => r.totalMs >= 60_000);
  say(`\n## Committed scripts by wall time, last ${scripts.days} days (a slow tool every run waits on)`);
  if (!timed.length) say('none over a minute in total');
  else {
    say('total   calls  sessions  median  longest  this session   script');
    for (const r of timed.slice(0, top)) {
      const mine = r.currentCalls ? `${r.currentCalls}× ${fmtDur(r.currentMs)}` : '—';
      say(`${fmtDur(r.totalMs).padStart(5)}  ${String(r.calls).padStart(6)}  ${String(r.sessions).padStart(8)}  ${fmtDur(r.medianMs).padStart(6)}  ${fmtDur(r.maxMs).padStart(7)}  ${mine.padStart(12)}   ${r.script}`);
    }
  }

  // A committed script pointed at the same outside page or service in session
  // after session, its output kept by nothing: each run cheap, the tool the
  // shared one, so neither the token ranking nor the two sections around this
  // one ever shows it.
  const ext = scripts.externalRepeats ?? [];
  say(`\n## The same outside input fetched again by a committed script, last ${scripts.days} days (≥ 3 sessions)`);
  if (!ext.length) say('none');
  else {
    say('a row is a candidate for keeping the output between runs with a bounded age');
    say('sessions  calls   total  first … last             this session   script → target');
    for (const r of ext.slice(0, top)) {
      const mine = r.currentCalls ? `${r.currentCalls}×` : '—';
      say(`${String(r.sessions).padStart(8)}  ${String(r.calls).padStart(5)}  ${fmtDur(r.totalMs).padStart(6)}  ${day(r.firstTs)} … ${day(r.lastTs)}  ${mine.padStart(12)}   ${r.script} → ${clip(r.target, 70)}`);
    }
    if (ext.length > top) say(`… ${ext.length - top} more in the JSON profile (scripts.externalRepeats)`);
  }

  // Skills listed to every agent, session after session, that the model never invoked: each
  // description is in every call's context, and only the person ever starts the skill, or no one.
  // Only the sessions together show it: one session's unused skill may be another's tool.
  const sk = scripts.skills;
  say(`\n## Listed skills the model never invoked, last ${scripts.days} days (listed in ≥ 3 sessions)`);
  if (!sk?.listed) say('no skill listing recorded');
  else {
    const idleChars = sk.idle.reduce((s, x) => s + x.chars, 0);
    const homes = new Map();
    for (const s of sk.idle) homes.set(s.home, (homes.get(s.home) ?? 0) + 1);
    say(`${sk.sessions} session(s) listed ${sk.listed} skills · the model invoked ${sk.invokedByModel} · ${sk.idle.length} never (${[...homes.entries()].map(([h, n]) => `${n} ${h}`).join(', ')}), ${fmtK(idleChars)} chars of listing`);
    if (sk.idle.length) say('home = where the skill\'s file is: only a project skill can be changed from the project');
    if (sk.idle.length) say('chars  sessions  typed by the user  home                skill');
    // The project's own first: they are the ones a proposal can change.
    const shown = [...sk.idle].sort((x, y) => (y.home === 'project') - (x.home === 'project') || y.chars - x.chars);
    for (const s of shown.slice(0, top)) say(`${String(s.chars).padStart(5)}  ${String(s.sessions).padStart(8)}  ${String(s.typed ? `${s.typed}×` : '—').padStart(17)}  ${s.home.padEnd(18)}  ${s.name}`);
    if (sk.idle.length > top) say(`… ${sk.idle.length - top} more in the JSON profile (scripts.skills.idle)`);
  }

  // Scripts written by hand that earlier sessions also wrote: the repetition
  // no single session can see, and the evidence for a shared script.
  say(`\n## Throwaway scripts this session wrote, against the last ${scripts.days} days (${scripts.historySessions} sessions, ${scripts.historyScripts} scripts)`);
  const seen = scripts.groups.filter((g) => g.earlierSessions.length || g.committed.length);
  const fresh = scripts.groups.length - seen.length;
  say(`${scripts.currentScripts} script(s) written · ${scripts.groups.length} kind(s) distinctive enough to compare · ${seen.length} with a precedent${fresh ? ` · ${fresh} new` : ''}`);
  if (seen.length) say("earlier = other sessions that wrote a script doing the same; committed = a tracked script under the project's script folders (settings → scriptDirs) or a plugin's tool that already does it");
  for (const g of seen.slice(0, top)) {
    const e = g.earlierSessions;
    say(`kind ${g.kind}: ${clip(g.names.join(', '), 70)}${g.count > 1 ? ` (${g.count} scripts)` : ''} · does: ${g.does.join(' ')}`);
    say(`        earlier: ${e.length ? `${e.length} session(s), ${day(e[0].ts)} … ${day(e[e.length - 1].ts)} — e.g. ${e.slice(-4).map((x) => `${x.name} (${day(x.ts)}, ${x.session.slice(0, 8)})`).join(', ')}` : 'none'}`);
    if (g.committed.length) say(`        committed: ${g.committed.slice(0, 3).map((c) => `${c.path} (${c.score.toFixed(2)})`).join(', ')}`);
  }

  // The sessions this session's command opened, each with how its run ended: a run the person
  // stopped before its result, with nothing committed, spent its whole cost on a result nobody
  // kept, and one session cannot show that earlier runs stopped at the same step.
  const cr = scripts.commandRuns;
  say(`\n## Sessions opened by the same command, last ${scripts.days} days${cr ? ` (${cr.command}: ${cr.sessions.length}, ${fmtK(cr.cost)} together, ${cr.stopped} stopped by the user)` : ''}`);
  if (!cr) say('this session was not opened by a slash command');
  else {
    say(`carried = the part of the cost that sent again the context each agent had built since its first call: the most fresh contexts could save, where later work did not need the earlier (${fmtK(cr.carried)} of the ${fmtK(cr.cost)})`);
    say("how it ended = the last call or reply the user stopped during the command's run, how far into the run, and what they typed next; commits = git commits made during the run");
    say('started           cost  carried  commits  how it ended');
    const shown = cr.sessions.length > top ? [...cr.sessions.filter((r) => !r.current).slice(-(top - 1)), cr.sessions.find((r) => r.current)].sort((a, b) => (a.run.at ?? 0) - (b.run.at ?? 0)) : cr.sessions;
    if (shown.length < cr.sessions.length) say(`… ${cr.sessions.length - shown.length} earlier in the JSON profile (scripts.commandRuns)`);
    const when = (ts) => (ts ? new Date(ts).toISOString().slice(0, 16).replace('T', ' ') : '?'.padEnd(16));
    for (const r of shown) {
      const { stop, next } = r.run;
      const how = !stop
        ? 'not stopped by the user'
        : `stopped at +${fmtDur(Math.max((stop.ts ?? 0) - (r.run.at ?? stop.ts), 0))}: ${stop.tool ? `${stop.tool}${stop.question ? ` "${clip(stop.question, 90)}"` : ''}` : 'a reply, as it was written'} · then ${next ? (next.command ?? `"${clip(next.text, 70)}"`) : 'the session ended'}`;
      say(`${when(r.run.at)}  ${fmtK(r.cost).padStart(5)}  ${(r.carried === undefined ? '-' : fmtK(r.carried)).padStart(7)}  ${String(r.commits).padStart(7)}  ${how}  — ${r.current ? 'this session' : r.session}`);
    }
  }

  // The person's messages, for the prevention pass: a correction, a revert or
  // a „that's wrong" is the evidence that a mistake reached the user. The first
  // is the task itself. The words typed, without the blocks an editor or Claude
  // Code sends ahead of them (a selection, an opened file), which would fill the
  // clip. Clipped here; whole (to 2000 chars) in the JSON profile.
  // What each message typed after the first led to: the calls up to the next one, which sent
  // again everything the session had built by then. A message whose work needs only what it says
  // itself (a branch to merge, a pull request to open) costs a fraction of that in a fresh session.
  const followUps = main.prompts.filter((p) => p.calls).sort((a, b) => b.freshSaves - a.freshSaves);
  if (followUps.length) {
    const saves = followUps.reduce((n, p) => n + p.freshSaves, 0);
    say(`\n## Messages typed after the first, by what a fresh session would have saved (${followUps.length}, ${fmtK(saves)} together, ${pct(saves)} of cost)`);
    say('main thread only · carried in = the context the session had built before the message, sent again on each of its calls; fresh = the most a session given only the message would have saved');
    say(' fresh   cost  calls  carried in      at  message');
    for (const p of followUps.slice(0, top)) say(`${fmtK(p.freshSaves).padStart(6)}  ${fmtK(p.cost).padStart(5)}  ${String(p.calls).padStart(5)}  ${fmtK(p.carriedIn).padStart(10)}  +${fmtDur((p.ts ?? first) - first).padStart(5)}  ${clip(p.words ?? p.text, 140)}`);
    if (followUps.length > top) say(`… ${followUps.length - top} more in the JSON profile (agents[0].prompts)`);
  }

  // What the user typed, and their answers to the questions the model asked them, in order. A
  // notice (a background task's, another agent's) arrives as a prompt but is no one's words.
  const said = [...main.prompts.slice(1).filter((p) => !p.notice), ...(main.answers ?? []).map((a) => ({ ...a, answer: true }))].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  if (said.length) {
    say(`\n## What the user said after the first message (${said.length})`);
    const shown = 40;
    for (const p of said.slice(0, shown)) say(`+${fmtDur((p.ts ?? first) - first).padStart(5)}  ${p.answer ? `answer: ${clip(p.words, 192)}` : clip(p.words ?? p.text, 200)}`);
    if (said.length > shown) say(`… ${said.length - shown} more in the JSON profile (agents[0].prompts, agents[0].answers)`);
  }

  return out.join('\n');
}

const args = parseArgs(process.argv.slice(2));
if (!args.previous && !sessionToProfile(process.env, args.session ?? null)) die('CLAUDE_CODE_SESSION_ID is not set: run this from inside a Claude Code session, or name one with --session <id>');
try {
  project = loadConfig({ settingsFile: args.settings ?? null });
} catch (err) {
  if (!(err instanceof RetroError)) throw err;
  console.error(`session-retro profile: ${err.message}`);
  for (const d of err.details) console.error(`  ${d}`);
  process.exit(err.exitCode);
}
const invoking = sessionToProfile(process.env, null);
/** Whether the invoking session did nothing before the retro, so the one before it is the one to profile. */
const auto = !args.previous && !args.session && (() => {
  const own = invoking && sessionFiles().find((f) => f.id === invoking);
  return Boolean(own) && retroFirst(headAndTail(own.path, own.stat.size).head);
})();
const previous = args.previous || auto ? findPrevious(invoking) : null;
if (args.previous && !previous) die(`no session of the project ended before this one, in ${project.transcriptDirs.join(', ') || 'no transcript folder'}`);
const sessionId = previous?.session ?? sessionToProfile(process.env, args.session ?? null);
const top = Math.max(Number(args.top ?? 15) || 15, 1);
const days = Math.max(Number(args['history-days'] ?? 30) || 30, 1);
const data = loadSession(sessionId);
const run = runSpanning(sessionId);
if (run) run.loaded = run.sessions.filter((id) => id !== sessionId && addRunSession(data, id));
// This session's row among its command's sessions, from its own agents (a run's earlier sessions are rows of their own).
const own = data.agents.filter((a) => !a.session);
const ended = runEnd(data.agents[0]);
const current = { session: sessionId, cost: own.reduce((n, a) => n + a.cost, 0), carried: own.reduce((n, a) => n + (a.carried ?? 0), 0), commits: commitsOf(own.flatMap((a) => a.calls), ended?.at ?? -Infinity, ended?.until ?? Infinity), run: ended };
const scripts = scriptHistoryReport(new Set([sessionId, ...(run?.loaded ?? [])]), days, current);
const known = projectKnowledge();
// One name for the copies of a file: a worktree's or the main tree's by its path in the project, a plugin's without its version.
known.nameOf = (path) => pluginFile(path) ?? projectRelative(path, [...known.roots, ...data.agents.slice(0, 1).map((a) => a.cwd).filter(Boolean)]) ?? path;
// What each agent loaded, without what the run made: a file it wrote, or one in a temporary folder.
const made = new Set(data.agents.flatMap((a) => [...writtenFiles({ calls: a.calls.filter((c) => c.name !== 'Edit' && c.name !== 'MultiEdit') })])); // an edit changes a doc, it does not make one
for (const a of data.agents) {
  a.instructions = loadsOf(a.loads ?? [], { skip: (p) => made.has(p) || /(?:^|\/)(?:tmp|scratchpad)\//.test(p) });
  delete a.loads;
}
// The committed tools each Bash call ran, for the session ledger and whoever queries the JSON.
for (const c of data.agents.flatMap((a) => a.calls)) {
  const ran = c.name === 'Bash' ? committedRunsOf(c.input?.command, known) : [];
  if (ran.length) c.ran = ran;
}
const outside = modelCallsOutside(data.agents, known);
// An edit's heading, from the file as it is now: where the session ran in another folder (an
// eval's fixture, a moved checkout), the same path under this project's root.
const sessionCwd = data.agents[0].cwd;
const headingOf = (file, text) => {
  const paths = [file];
  if (sessionCwd && String(file).startsWith(`${sessionCwd}/`)) for (const root of [project.projectRoot, project.mainTree]) paths.push(join(root, String(file).slice(sessionCwd.length + 1)));
  for (const path of paths) {
    try {
      return headingIn(readFileSync(path, 'utf8'), text);
    } catch {
      // not there: the next place
    }
  }
  return null;
};
const rechecks = findChecksRunAgain(own, { headingOf });
const stalls = findStalls(data.agents);
const text = report(data, top, scripts, { run: run?.loaded.length ? run : null, known, outside, rechecks, stalls });
// A retro typed into the session it profiles sends again, on each of its own calls, all the
// session built before it; typed first in a fresh session, it profiles this one as the one before.
const retroPrompt = !previous && sessionId === process.env.CLAUDE_CODE_SESSION_ID ? data.agents[0].prompts.filter((p) => !p.notice).at(-1) : null;
const inOwnSession = retroPrompt && retroPrompt !== data.agents[0].prompts[0] && retroPrompt.carriedIn > 0
  ? `this retro runs in the session it profiles: each of its calls sends again the ${fmtK(retroPrompt.carriedIn)} the session built before it (about ${fmtK(retroPrompt.carriedIn * 0.1)} a call at the read price); typed first in a fresh session, after /clear, a retro profiles this one as the session before`
  : null;
const [heading, ...rest] = text.split('\n');
console.log([heading, ...(previous ? [previousLine(previous, auto)] : []), ...(inOwnSession ? [inOwnSession] : []), ...rest].join('\n'));
const jsonDir = join(tmpdir(), 'session-retro');
mkdirSync(jsonDir, { recursive: true });
const jsonPath = join(jsonDir, `${sessionId}.json`);
const previousOf = previous && { how: previous.how, at: previous.at, close: previous.close, flag: !auto };
writeFileSync(jsonPath, JSON.stringify({ session: sessionId, ...(previousOf ? { previous: previousOf } : {}), time: runTime(data.agents, stalls), stalls, questionWaits: questionWaits(data.agents, stalls).map(({ chain, ...q }) => ({ ...q, chain: chain.map((r) => ({ id: r.agent.id, startTs: r.startTs, endTs: r.endTs, durationMs: r.durationMs })) })), agents: data.agents, outside, scripts, rechecks, chain: longestChain(data.agents, 'main', { stalls }).rows.map((r) => ({ id: r.agent.id, parent: r.agent.parent, prev: r.prev?.id ?? null, startTs: r.startTs, endTs: r.endTs, durationMs: r.durationMs, stalledMs: r.stalledMs, gapMs: r.gapMs, during: r.during.map((d) => d.id), before: r.before, reads: r.reads, shared: r.shared })) }, null, 1));
console.log(`\nfull profile: ${jsonPath}`);
