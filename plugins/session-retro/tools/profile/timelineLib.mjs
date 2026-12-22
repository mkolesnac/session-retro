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
 *                         because it waited on the user. A minute saved is a share of this, as
 *                         a token saved is a share of the cost
 *
 * An agent is `{ id, label, parent, firstTs, lastTs, calls }`, as `profile.mjs` loads it: the
 * main thread's id is `main`, a subagent's parent is the id of the agent that started it.
 */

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
 * `onChain` counts the rows; `beside`, the other agents that started none of their own.
 */
export function longestChain(agents, root = 'main') {
  const timed = agents.filter((a) => Number.isFinite(a.firstTs) && Number.isFinite(a.lastTs));
  const top = timed.find((a) => a.id === root);
  if (!top) return { rows: [], spanMs: 0, onChain: 0, beside: 0 };
  const parents = new Set(timed.map((a) => a.parent).filter(Boolean));
  const leaves = timed.filter((a) => a.id !== root && !parents.has(a.id) && a.firstTs >= top.firstTs);
  // A last line can fall a moment after the call that started the next agent.
  const slack = 5e3;
  const picked = [];
  let cursor = top.lastTs + slack;
  for (;;) {
    let best = null;
    for (const k of leaves) if (k.lastTs <= cursor && !picked.includes(k) && (!best || k.lastTs > best.lastTs)) best = k;
    if (!best) break;
    picked.unshift(best);
    cursor = best.firstTs + slack;
  }
  const rows = picked.map((a, i) => {
    const prev = picked[i - 1] ?? null;
    const from = prev ? prev.lastTs : top.firstTs;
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
    return { agent: a, prev, startTs: a.firstTs, endTs: a.lastTs, durationMs: a.lastTs - a.firstTs, gapMs: Math.max(0, a.firstTs - from), during, before, reads, shared };
  });
  return { rows, spanMs: top.lastTs - top.firstTs, onChain: rows.length, beside: leaves.length - rows.length };
}

/**
 * The run's own time, in ms: `{ wallMs, waitMs, runMs }`. `waitMs` is the time the session waited
 * on the user (an agent's `userWaits`: before a message they typed, and while a question was open)
 * and no agent worked; an agent working while the user was away kept the run going. An agent that
 * starts others only waits, so it does not count as working.
 */
export function runTime(agents) {
  const timed = agents.filter((a) => Number.isFinite(a.firstTs) && Number.isFinite(a.lastTs));
  if (!timed.length) return { wallMs: 0, waitMs: 0, runMs: 0 };
  const wallMs = Math.max(...timed.map((a) => a.lastTs)) - Math.min(...timed.map((a) => a.firstTs));
  const parents = new Set(timed.map((a) => a.parent).filter(Boolean));
  const busy = union(timed.filter((a) => a.parent && !parents.has(a.id)).map((a) => [a.firstTs, a.lastTs]));
  let waitMs = 0;
  for (const [from, to] of union(timed.flatMap((a) => a.userWaits ?? []))) {
    waitMs += to - from;
    for (const [b, e] of busy) waitMs -= Math.max(Math.min(e, to) - Math.max(b, from), 0);
  }
  return { wallMs, waitMs, runMs: wallMs - waitMs };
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
