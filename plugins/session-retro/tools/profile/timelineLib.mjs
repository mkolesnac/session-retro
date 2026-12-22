/**
 * Pure half of the profile's "Agents one after another" section: a run's elapsed time, by
 * the agent that waited on whom.
 *
 * The token ranking cannot show where a long run's hours went. An agent that starts others
 * and waits on each in turn (a command's main thread, a coordinator, a deputy) makes the run
 * as long as the sum of its agents' times, however little each one costs. Two agents that
 * need nothing of each other could have run at the same time, and then the run is as long as
 * the longer of the two. Whether a later agent needed an earlier one is read in their briefs
 * and the scripts they ran; the calls give some evidence: the files the later one read that
 * the earlier one made.
 *
 *   agentSteps(agents)   for each agent that started others, its agents grouped into steps
 *                        (agents that ran at the same time), in the order the steps ran
 *   stepChain(steps)     each step's time, the gap before it, and the earlier steps whose
 *                        files it read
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
 * running a command, which are most often what the command wrote (a script's output read back).
 * A file it read before any command is an input, not an output, even when it reads it again.
 */
export function writtenFiles(agent) {
  const out = new Set();
  const seen = new Set();
  let ran = false;
  for (const c of agent.calls ?? []) {
    const field = WRITES[c.name];
    if (field && typeof c.input?.[field] === 'string') out.add(c.input[field]);
    const r = READS[c.name];
    if (r && typeof c.input?.[r] === 'string') {
      const p = c.input[r].replace(/\/+$/, '');
      if (ran && !seen.has(p)) out.add(p);
      seen.add(p);
    }
    if (c.name === 'Bash') ran = true;
  }
  return out;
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

/**
 * For each agent with two or more agents of its own: `{ parent, steps }`, a step being
 * `{ agents, startTs, endTs }`, the agents that ran at the same time (each started before the
 * others in the step had all ended), steps in the order they ran. Agents with no timestamps
 * are left out.
 */
export function agentSteps(agents) {
  const byParent = new Map();
  for (const a of agents) {
    if (!a.parent || !Number.isFinite(a.firstTs) || !Number.isFinite(a.lastTs)) continue;
    if (!byParent.has(a.parent)) byParent.set(a.parent, []);
    byParent.get(a.parent).push(a);
  }
  const out = [];
  for (const [parentId, kids] of byParent) {
    if (kids.length < 2) continue;
    const parent = agents.find((a) => a.id === parentId) ?? { id: parentId, label: parentId };
    kids.sort((x, y) => x.firstTs - y.firstTs || x.lastTs - y.lastTs);
    const steps = [];
    for (const k of kids) {
      const last = steps.at(-1);
      if (last && k.firstTs < last.endTs) {
        last.agents.push(k);
        last.endTs = Math.max(last.endTs, k.lastTs);
      } else steps.push({ agents: [k], startTs: k.firstTs, endTs: k.lastTs });
    }
    out.push({ parent, steps });
  }
  return out;
}

/**
 * One agent's steps as the profile shows them: each step with `durationMs`, `gapMs` (from the
 * end of the step before to its start: the parent's own work, or a wait on something else) and
 * `readsFrom`, the earlier steps whose files its agents read (`reads`). Then the chain's
 * `spanMs` (first start to last end), `busyMs` (its steps' times added up) and `longestMs`.
 * A reading the calls show is evidence that a step needed an earlier one; no reading is not
 * evidence that it did not: a step can need another through its brief, or through a script
 * that reads what the step before made. Which steps could run at the same time is read in the
 * briefs and the scripts, not here.
 */
export function stepChain(steps) {
  const written = steps.map((s) => new Set(s.agents.flatMap((a) => [...writtenFiles(a)])));
  const rows = steps.map((s, i) => {
    const earlier = new Set(written.slice(0, i).flatMap((w) => [...w]));
    const reads = new Set(s.agents.flatMap((a) => [...readOf(a, earlier)].filter((f) => !writtenFiles(a).has(f) || readBeforeWriting(a, f))));
    const readsFrom = [...new Set([...reads].map((f) => written.findLastIndex((w, j) => j < i && w.has(f))))].filter((j) => j >= 0).sort((x, y) => x - y);
    return { ...s, index: i, durationMs: s.endTs - s.startTs, gapMs: i ? s.startTs - steps[i - 1].endTs : 0, reads: [...reads], readsFrom };
  });
  return {
    rows,
    spanMs: rows.length ? rows.at(-1).endTs - rows[0].startTs : 0,
    busyMs: rows.reduce((n, r) => n + r.durationMs, 0),
    longestMs: rows.length ? Math.max(...rows.map((r) => r.durationMs)) : 0,
  };
}

/** Whether the agent read `file` before its first write of it. */
function readBeforeWriting(agent, file) {
  let wrote = false;
  for (const c of agent.calls ?? []) {
    if (WRITES[c.name] && c.input?.[WRITES[c.name]] === file) wrote = true;
    if (!wrote && readOf({ calls: [c] }, new Set([file])).size) return true;
  }
  return false;
}
