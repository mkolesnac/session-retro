/**
 * Pure half of the profile's "The run's longest chain" section: a run's elapsed time, by what
 * it waited on.
 *
 * The token ranking cannot show where a long run's hours went. An agent that starts others
 * and waits on each in turn (a command's main thread, a coordinator, a lead) makes the run
 * as long as the sum of its agents' times, however little each one costs. Two agents that
 * need nothing of each other could have run at the same time, and then the run is as long as
 * the longer of the two. Whether a later agent needed an earlier one is read in their briefs
 * and the scripts they ran; the calls give some evidence: the files the later one read that
 * the earlier one made, leaving out the files the later one writes too (a stylesheet each phase
 * adds to is no sign that one needs the other).
 *
 *   longestChain(agents)  the agents the run waited on, one after another, across every
 *                         level and parent, with what each read of the one before it
 *   runTime(agents)       the run's own time: its wall time without the time nothing ran
 *                         because it waited on the user, and without the time it stood still.
 *                         A minute saved is a share of this, as a token saved is a share of
 *                         the cost
 *   findStalls(agents)    the stretches in which it stood still: no transcript got a line, and
 *                         neither the user nor a tool call accounts for it
 *   questionWaits(agents) how long the user waited before each question the run asked them, and
 *                         what the run did in that time
 *
 * An agent is `{ id, label, parent, firstTs, lastTs, calls }`, as `profile.mjs` loads it: the
 * main thread's id is `main`, a subagent's parent is the id of the agent that started it.
 */

import { REJECTED } from './sessionLib.mjs';

/** Calls that write a file, and the input field that names it. */
const WRITES = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
/** Calls that read a file or a folder, and the input field that names it. */
const READS = { Read: 'file_path', Grep: 'path', Glob: 'path', NotebookRead: 'notebook_path' };

/**
 * The files an agent made: those its calls wrote (Write, Edit), and those it first read after
 * running a command that names them, or a folder holding them, as its output (`> file`,
 * `tee file`, `-o`, `--out`, `--output`, `--dest`): a script's output read back. A file it read
 * before any such command is an input, not an output, even when it reads it again, and so is a
 * file a command only reads (`grep x doc.md`, `wc doc.md`) and one no command names.
 */
export function writtenFiles(agent) {
  const out = new Set();
  const seen = new Set();
  const commands = [];
  for (const c of agent.calls ?? []) {
    const field = WRITES[c.name];
    if (field && typeof c.input?.[field] === 'string') out.add(c.input[field]);
    const r = READS[c.name];
    if (r && typeof c.input?.[r] === 'string') {
      const p = c.input[r].replace(/\/+$/, '');
      if (!seen.has(p) && commands.some((cmd) => outputs(cmd).some((o) => names(o, p)))) out.add(p);
      seen.add(p);
    }
    if (c.name === 'Bash' && typeof c.input?.command === 'string') commands.push(c.input.command);
  }
  return out;
}

/** The paths a command names as its output: after `>`, `>>`, `tee`, `-o`, `--out`, `--output`, `--out-dir`, `--dest`. */
function outputs(command) {
  const re = /(?:>>?|\btee(?:\s+-a)?|(?:^|\s)-o|--out(?:put)?(?:-dir)?|--dest(?:ination)?)(?:\s+|=)?["']?([^\s"'|;&<>]+)/g;
  return [...command.matchAll(re)].map((m) => m[1].replace(/\/+$/, '')).filter((t) => t && !t.startsWith('&') && t !== '/dev/null');
}

/** Whether an output path names a file: the file itself or a folder holding it, in full or by its last two parts. */
function names(output, path) {
  if (path === output || path.startsWith(`${output}/`)) return true;
  const parts = path.split('/').filter(Boolean);
  for (let n = parts.length; n >= 1; n -= 1) {
    const tail = parts.slice(Math.max(0, n - 2), n).join('/');
    if (tail.includes('/') && (output === tail || output.endsWith(`/${tail}`))) return true;
  }
  return false;
}

/**
 * Of `files` (written before), those an agent's calls read: a Read, Grep or Glob of the file or
 * of a folder holding it, or a Bash command that names it. A file the agent wrote itself first
 * is not a reading of the one before's.
 */
export function readOf(agent, files) {
  const hit = new Set();
  if (!files.size) return hit;
  const list = [...files];
  for (const c of agent.calls ?? []) {
    const field = READS[c.name];
    if (field && typeof c.input?.[field] === 'string') {
      const p = c.input[field].replace(/\/+$/, '');
      for (const f of list) if (f === p || f.startsWith(`${p}/`)) hit.add(f);
    } else if (c.name === 'Bash' && typeof c.input?.command === 'string') {
      for (const f of list) if (c.input.command.includes(f) || c.input.command.includes(relativeTail(f))) hit.add(f);
    }
  }
  return hit;
}

/** The last two parts of a path (`guide/AF-01.md`), so a command run from the project's folder still names it. */
function relativeTail(path) {
  const parts = path.split('/').filter(Boolean);
  return parts.slice(-2).join('/');
}

/** The files an agent's calls wrote by name (Write, Edit), with no guess at a script's output. */
function namedWrites(agent) {
  const out = new Set();
  for (const c of agent.calls ?? []) {
    const field = WRITES[c.name];
    if (field && typeof c.input?.[field] === 'string') out.add(c.input[field]);
  }
  return out;
}

/**
 * The run's longest chain: from the end of the main thread (`root`) back through the agent that
 * ended last, then the one that ended last before that one started, and so on, over the agents
 * that started none of their own (an agent that only starts others and waits is its agents'
 * time, and a coordinator that lives the whole run would hide them). So the chain crosses every
 * level and every parent, and an agent that ran beside it, ending after the next one on it had
 * started, is not on it: however long it ran, the run did not wait on it.
 *
 * Returns `{ rows, spanMs, onChain, beside }`. A row is `{ agent, prev, startTs, endTs,
 * durationMs, gapMs, during, before, reads, shared }` in the order the chain ran: `prev` is the
 * agent before it on the chain (null for the first), `gapMs` the time from that one's end (or
 * the main thread's start) to its start, spent in a parent's own work, a wait on the user, or an
 * agent beside the chain, which `during` lists (the agents beside it that ran in the gap).
 * `before` says what the agent read of what `prev` made: `reads` (files `prev` made that it
 * does not write itself, in `reads`) or `none seen`, which does not show it needed nothing: a
 * brief or a script can carry what the other made. Files both write, such as one stylesheet each
 * edits, are in `shared` and decide nothing: what each adds to them is read in the files.
 * `onChain` counts the agents in the rows; `beside`, the other agents that started none of their own.
 * `stalls` (`findStalls`) are left out of `durationMs` and `gapMs`; a row's `stalledMs` is what
 * was left out of its agent's time.
 *
 * An agent that ended and was started again later is one entry for each stretch it worked: what the
 * run did in between was not a wait on it.
 *
 * With `from` and `to` it is the chain of that stretch of the run alone: back from `to`, over the
 * agents that ended in it. An agent still running at `to` ran beside it, and one that was running
 * already at `from` counts from there.
 */
export function longestChain(agents, root = 'main', { stalls = [], from: since = null, to: until = null } = {}) {
  const timed = agents.filter((a) => Number.isFinite(a.firstTs) && Number.isFinite(a.lastTs));
  const top = timed.find((a) => a.id === root);
  if (!top) return { rows: [], spanMs: 0, onChain: 0, beside: 0 };
  const begin = since ?? top.firstTs;
  const end = until ?? top.lastTs;
  const parents = new Set(timed.map((a) => a.parent).filter(Boolean));
  const leaves = timed.filter((a) => a.id !== root && !parents.has(a.id)).flatMap(stints).filter((a) => (since === null ? a.firstTs >= begin : a.lastTs > begin && a.firstTs < end));
  // A last line can fall a moment after the call that started the next agent.
  const slack = 5e3;
  const picked = [];
  let cursor = end + slack;
  while (cursor > begin) {
    let best = null;
    for (const k of leaves) if (k.lastTs <= cursor && !picked.includes(k) && (!best || k.lastTs > best.lastTs)) best = k;
    if (!best) break;
    picked.unshift(best);
    cursor = best.firstTs + slack;
  }
  const rows = picked.map((a, i) => {
    const prev = picked[i - 1] ?? null;
    const from = prev ? prev.lastTs : begin;
    const startTs = Math.max(a.firstTs, begin);
    const stalledMs = overlap(stalls, startTs, a.lastTs);
    const during = leaves.filter((k) => !picked.includes(k) && k.firstTs < a.firstTs && k.lastTs > from && a.firstTs - from >= 60e3);
    let before = null;
    let reads = [];
    let shared = [];
    if (prev) {
      const hit = readOf(a, writtenFiles(prev));
      const mine = namedWrites(a);
      shared = [...hit].filter((f) => mine.has(f));
      reads = [...hit].filter((f) => !mine.has(f));
      before = reads.length ? 'reads' : 'none seen';
    }
    const gapMs = Math.max(0, a.firstTs - from);
    return { agent: a, prev, startTs, endTs: a.lastTs, durationMs: a.lastTs - startTs - stalledMs, stalledMs, gapMs: gapMs && gapMs - overlap(stalls, from, a.firstTs), during, before, reads, shared };
  });
  return { rows, spanMs: end - begin, onChain: new Set(rows.map((r) => r.agent.id)).size, beside: new Set(leaves.filter((k) => !picked.some((p) => p.id === k.id)).map((k) => k.id)).size };
}

/**
 * A stretch in which nothing was written counts as a stall from this length. A sleeping laptop wakes
 * for under a minute every few minutes, and an agent's retry then writes a line, so one night is
 * many short silences: on a real run of fifteen hours, beside the system's own sleep log, five
 * minutes found nearly all of the sleep and nothing else, and ten minutes found half of it.
 */
export const STALL_MS = 5 * 60e3;

/** Calls that answer at once: one that stays open for long is not at work (it waits on a permission prompt, or the computer slept). */
const AT_ONCE = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'NotebookRead', 'Grep', 'Glob', 'Skill', 'ToolSearch', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'SendMessage']);
/** Calls Claude Code stops after ten minutes, unless the call asks for longer (`timeout`). */
const BOUNDED = new Set(['Bash', 'PowerShell', 'BashOutput', 'TaskOutput', 'WebFetch', 'WebSearch']);
const CALL_LIMIT_MS = 10 * 60e3;
/** Output tokens a model writes in a second, at the slowest: a long reply is written before its line appears. */
const SLOWEST_TOKENS_PER_S = 30;

/** An agent as the stretches it worked, each with its own times and calls: itself, where it never ended and was started again. */
function stints(a) {
  const idle = (a.quiet ?? []).filter((q) => q.idle);
  if (!idle.length) return [a];
  return without([[a.firstTs, a.lastTs]], idle.map((q) => [q.from, q.to])).map(([firstTs, lastTs]) => ({ ...a, firstTs, lastTs, calls: (a.calls ?? []).filter((c) => c.startedAt >= firstTs && c.startedAt <= lastTs) }));
}

/** The agents that started none of their own, each with the stretches it was at work: from its first line to its last, without the time it had ended and waited to be started again. */
function working(timed) {
  const parents = new Set(timed.map((a) => a.parent).filter(Boolean));
  return timed.filter((a) => a.parent && !parents.has(a.id)).flatMap((a) => without([[a.firstTs, a.lastTs]], (a.quiet ?? []).filter((q) => q.idle).map((q) => [q.from, q.to])));
}

/** The stretches in which every transcript of the run was silent at once, between a main thread's first line and its last. */
function allSilent(timed) {
  // Outside its first and last line an agent is silent too.
  let silent = union(timed.filter((a) => !a.parent).map((a) => [a.firstTs, a.lastTs]));
  for (const a of timed) silent = without(silent, without([[a.firstTs, a.lastTs]], (a.quiet ?? []).map((q) => [q.from, q.to])));
  return silent;
}

/**
 * The time the session waited on the user and no agent worked, as intervals. While a question is
 * open an agent that writes nothing is not at work, even one that goes on after the answer.
 */
function waitsOnUser(timed) {
  const open = union(timed.flatMap((a) => (a.calls ?? []).filter((c) => c.name === 'AskUserQuestion' && Number.isFinite(c.startedAt) && c.durationMs > 0).map((c) => [c.startedAt, c.startedAt + c.durationMs])));
  const answering = allSilent(timed).flatMap(([from, to]) => open.map(([b, e]) => [Math.max(b, from), Math.min(e, to)]).filter(([b, e]) => e - b >= STALL_MS));
  return union([...without(union(timed.flatMap((a) => a.userWaits ?? [])), working(timed)), ...answering]);
}

/**
 * The stretches of five minutes or more in which the run stood still, as `[from, to]` in order:
 * no transcript of the run got a line, and nothing in them accounts for that. Not a stall:
 *   - a wait on the user while no agent worked, and any silence while a question was open;
 *   - a tool call at work: until its limit for a call that has one (a Bash call's `timeout`, else
 *     ten minutes), until its result for one that has none (an MCP server's tool). A call that
 *     answers at once (Read, Edit) is never at work that long, and an agent's own transcript
 *     shows whether it worked;
 *   - a wait that ended with the notice of a background command, or with another message that
 *     no agent of the run sent;
 *   - the writing of a long reply, by the tokens it came to.
 * What is left is a computer that slept, a connection or a service that was down, a usage limit,
 * or a permission prompt nobody answered. The transcripts do not say which. An agent's `quiet`
 * holds the stretches in which its own transcript got no line (`profileTranscript`).
 */
export function findStalls(agents) {
  const timed = agents.filter((a) => Number.isFinite(a.firstTs) && Number.isFinite(a.lastTs));
  const silent = allSilent(timed).filter(([from, to]) => to - from >= STALL_MS);
  if (!silent.length) return [];
  const accounted = [...waitsOnUser(timed)];
  const ids = new Set(timed.map((a) => a.id));
  const calls = new Map(timed.flatMap((a) => (a.calls ?? []).map((c) => [c.id, c])));
  for (const c of calls.values()) {
    if (!Number.isFinite(c.startedAt) || c.durationMs === null || c.durationMs === undefined) continue;
    if (AT_ONCE.has(c.name) || c.name === 'Agent' || c.name === 'Task' || c.name === 'AskUserQuestion') continue;
    const limit = BOUNDED.has(c.name) ? Number(c.input?.timeout) || CALL_LIMIT_MS : Infinity;
    accounted.push([c.startedAt, c.startedAt + Math.min(c.durationMs, limit)]);
  }
  for (const a of timed) {
    for (const q of a.quiet ?? []) if (q.out) accounted.push([q.to - (q.out / SLOWEST_TOKENS_PER_S) * 1e3, q.to]);
    for (const p of a.prompts ?? []) {
      if (!p.notice || !Number.isFinite(p.ts)) continue;
      const started = calls.get(/<tool-use-id>\s*([^<\s]+)/.exec(p.text)?.[1]);
      const fromAgent = started ? started.name === 'Agent' || started.name === 'Task' : ids.has(/<task-id>\s*([^<\s]+)/.exec(p.text)?.[1]);
      if (fromAgent) continue;
      const wait = silent.find(([from, to]) => p.ts > from && p.ts <= to);
      if (wait) accounted.push([Math.max(started?.startedAt ?? wait[0], wait[0]), p.ts]);
    }
  }
  return without(silent, accounted).filter(([from, to]) => to - from >= STALL_MS);
}

/**
 * The run's own time, in ms: `{ wallMs, waitMs, stallMs, runMs }`. `waitMs` is the time the
 * session waited on the user (an agent's `userWaits`: before a message they typed, and while a
 * question was open) and no agent worked; an agent working while the user was away kept the run
 * going. An agent that starts others only waits, so it does not count as working. `stallMs` is
 * the time the run stood still (`findStalls`). The run time is the wall time without both.
 */
export function runTime(agents, stalls = findStalls(agents)) {
  const timed = agents.filter((a) => Number.isFinite(a.firstTs) && Number.isFinite(a.lastTs));
  if (!timed.length) return { wallMs: 0, waitMs: 0, stallMs: 0, runMs: 0 };
  const wallMs = Math.max(...timed.map((a) => a.lastTs)) - Math.min(...timed.map((a) => a.firstTs));
  const waitMs = length(waitsOnUser(timed));
  const stallMs = length(stalls);
  return { wallMs, waitMs, stallMs, runMs: wallMs - waitMs - stallMs };
}

/**
 * How long the user waited before each question the run asked them, in the order asked. A wait
 * starts at what the user last gave the run (the message that started it, a later one, the answer
 * to the question before) and ends when the question is asked: with AskUserQuestion, or in a reply
 * that ends on one (`prompts[].replyTo`). A reply that asked nothing ends a wait too, but is no
 * row; a message typed while agents worked ends none, since the run went on.
 *
 * A row is `{ question, more, askedAt, from, waitMs, stalledMs, answerMs, chain, ownMs }`: `more`
 * counts the other questions of the same call, `waitMs` leaves out what the run stood still
 * (`stalledMs`), `answerMs` is how long the user took (null when they gave none), `chain` the
 * agents the question waited on (`longestChain` of that stretch) and `ownMs` the rest of the
 * wait: the main thread's own work, and that of agents that start others.
 */
export function questionWaits(agents, stalls = findStalls(agents), root = 'main') {
  // A question call that failed on its own (a wrong field) never reached the user.
  const main = agents.find((a) => a.id === root);
  if (!main || !Number.isFinite(main.firstTs)) return [];
  const asked = (main.calls ?? []).filter((c) => c.name === 'AskUserQuestion' && Number.isFinite(c.startedAt) && !(c.isError && !REJECTED.test(c.errorText ?? ''))).map((c) => {
    const list = Array.isArray(c.input?.questions) ? c.input.questions : [];
    return { from: c.startedAt, to: c.durationMs === null || c.durationMs === undefined ? null : c.startedAt + c.durationMs, question: String(list[0]?.question ?? ''), more: Math.max(list.length - 1, 0) };
  });
  const busy = working(agents.filter((a) => Number.isFinite(a.firstTs) && Number.isFinite(a.lastTs)));
  const typed = (main.prompts ?? []).filter((p) => !p.notice && Number.isFinite(p.ts));
  for (const [from, to] of main.userWaits ?? []) {
    if (asked.some((q) => q.from === from)) continue;
    const reply = typed.find((p) => p.ts === to)?.replyTo ?? null;
    if (!reply && busy.some(([b, e]) => b <= from && e > from)) continue;
    asked.push({ from, to, question: reply, more: 0 });
  }
  const rows = [];
  let since = typed[0]?.ts ?? main.firstTs;
  for (const q of asked.sort((a, b) => a.from - b.from)) {
    if (q.question !== null && q.from >= since) {
      const stalledMs = overlap(stalls, since, q.from);
      const waitMs = q.from - since - stalledMs;
      const chain = longestChain(agents, root, { stalls, from: since, to: q.from }).rows;
      rows.push({ question: q.question, more: q.more, askedAt: q.from, from: since, waitMs, stalledMs, answerMs: q.to === null ? null : q.to - q.from, chain, ownMs: Math.max(waitMs - chain.reduce((n, r) => n + r.durationMs, 0), 0) });
    }
    since = Math.max(since, q.to ?? q.from);
  }
  return rows;
}

/** Intervals `[from, to]`, in order, with those that touch made one. */
function union(intervals) {
  const out = [];
  for (const [from, to] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** The intervals `from` with the time of the intervals `cut` taken out. */
function without(from, cut) {
  let out = from;
  for (const [b, e] of union(cut)) out = out.flatMap(([x, y]) => (e <= x || b >= y ? [[x, y]] : [[x, b], [e, y]].filter(([p, q]) => q > p)));
  return out;
}

const length = (intervals) => intervals.reduce((n, [from, to]) => n + to - from, 0);

/** How much of `[from, to]` the intervals cover. They do not overlap each other. */
export const overlap = (intervals, from, to) => intervals.reduce((n, [b, e]) => n + Math.max(Math.min(e, to) - Math.max(b, from), 0), 0);
