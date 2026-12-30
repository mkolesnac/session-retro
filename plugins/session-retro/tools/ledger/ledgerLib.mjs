/**
 * The pure half of the session ledger: one line per finished session of the project, kept by
 * the session watcher (`session-retro watch check`) in
 * `~/.cache/session-retro/<project slug>/ledger.jsonl` (one ledger per Claude Code configuration
 * folder: lib/projectRoot.mjs, userStateDir). A line is made from the session's
 * profile (the JSON `session-retro profile` writes) with no model call, so the ledger costs
 * nothing to keep. It is what later sessions are compared against: what each session cost,
 * how long it took, how much of that was waiting on the user, the command that opened it and
 * where the user interrupted its run, the commits made in it, the committed tools it ran, the
 * hooks that refused it a call, and what the watcher found in it.
 */
import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';

import { commitsOf, openingCommand, refusingHook, runEnd } from '../profile/sessionLib.mjs';
import { ranTheRetro, signalsOf } from '../watch/watchLib.mjs';

/** The version of a ledger line's shape. */
export const LEDGER_VERSION = 1;

/** The ledger's file name, in the project's user state folder. */
export const LEDGER_FILE = 'ledger.jsonl';

const sumBy = (list, f) => list.reduce((s, x) => s + (f(x) ?? 0), 0);
const unique = (list) => [...new Set(list)];

/**
 * A path as the ledger keeps it: relative to the project root it is under (the main tree or a
 * worktree, the deepest that holds it), or under `~`, so that one file reads the same in
 * every session.
 */
export function ledgerPath(path, roots = [], home = homedir()) {
  if (isAbsolute(path)) {
    for (const root of [...roots].sort((a, b) => b.length - a.length)) {
      const rel = relative(root, path);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/');
    }
  }
  if (home && path.startsWith(home + sep)) return `~/${path.slice(home.length + 1).split(sep).join('/')}`;
  return path;
}

/**
 * The committed tools the session ran, most calls first: `{ tool, calls, ms, cost }`. `ms` is
 * the time of the calls and of the model calls that made them, added up over agents that ran
 * side by side; a call that ran several tools counts for each, its time and cost shared.
 */
export function toolsRun(agents) {
  const by = new Map();
  for (const c of agents.flatMap((a) => a.calls ?? [])) {
    for (const tool of c.ran ?? []) {
      const row = by.get(tool) ?? { tool, calls: 0, ms: 0, cost: 0 };
      row.calls += 1;
      row.ms += ((c.durationMs ?? 0) + (c.modelMs ?? 0)) / c.ran.length;
      row.cost += (c.cost ?? 0) / c.ran.length;
      by.set(tool, row);
    }
  }
  return [...by.values()].map((r) => ({ ...r, ms: Math.round(r.ms), cost: Math.round(r.cost) })).sort((a, b) => b.calls - a.calls);
}

/** The hooks that refused a call of the session, most refusals first: `{ hook, calls }`. */
export function refusalsOf(agents) {
  const by = new Map();
  for (const c of agents.flatMap((a) => a.calls ?? [])) {
    const hook = c.isError ? refusingHook(c.errorText) : null;
    if (hook) by.set(hook, (by.get(hook) ?? 0) + 1);
  }
  return [...by.entries()].map(([hook, calls]) => ({ hook, calls })).sort((a, b) => b.calls - a.calls);
}

/** The committed scripts whose job a throwaway script of this session did by hand (the profile's lookalikes). */
const byHandOf = (profile) =>
  unique((profile.scripts?.groups ?? []).filter((g) => (g.scripts ?? []).some((s) => s.session === profile.session)).flatMap((g) => (g.committed ?? []).map((c) => c.path)));

/**
 * A profile (`{ session, agents, scripts }`) → its ledger line.
 *   endedAt  when the session ended (ms); the last transcript line's time when not given
 *   noted    whether the watcher kept a note about it
 *   roots    the project's roots (main tree, worktrees), to which instruction file paths are made relative
 *   backfill whether `session-retro ledger backfill` added it, after the session ended, in
 *            place of the watcher (so no note was ever considered)
 */
export function entryFor(profile, { endedAt = null, noted = false, roots = [], home = homedir(), backfill = false } = {}) {
  const agents = profile.agents ?? [];
  const main = agents.find((a) => a.id === 'main') ?? agents[0] ?? {};
  const first = Math.min(...agents.map((a) => a.firstTs ?? Infinity));
  const last = Math.max(...agents.map((a) => a.lastTs ?? -Infinity));
  const wallMs = Number.isFinite(first) && Number.isFinite(last) ? last - first : 0;
  const askMs = sumBy((main.calls ?? []).filter((c) => c.name === 'AskUserQuestion'), (c) => c.durationMs);
  const userWaitMs = Math.min((main.promptWaitMs ?? 0) + (main.betweenTurnsMs ?? 0) + askMs, wallMs);
  const usage = { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 };
  for (const a of agents) for (const k of Object.keys(usage)) usage[k] += a.usage?.[k] ?? 0;
  // A run over several sessions is profiled whole, but each of its sessions has a line of its own.
  const own = agents.filter((a) => !a.session || a.session === profile.session);
  // The main thread's instruction files, then those only a subagent loaded (a nested CLAUDE.md in
  // the folder it worked in), marked `sub` and in no size: they are no part of what the session carried.
  const inLedger = (f) => ({ path: ledgerPath(f.path, roots, home), kind: f.kind ?? null, chars: f.chars });
  const instructions = (main.instructionFiles ?? []).map(inLedger);
  for (const f of own.filter((a) => a !== main).flatMap((a) => a.instructionFiles ?? []).map(inLedger)) {
    if (!instructions.some((x) => x.path === f.path)) instructions.push({ ...f, sub: true });
  }
  // The run of the command that opened the session: where the user interrupted it, and its commits.
  const run = runEnd(main);
  return {
    v: LEDGER_VERSION,
    session: profile.session,
    startedAt: Number.isFinite(first) ? new Date(first).toISOString() : null,
    endedAt: new Date(endedAt ?? (Number.isFinite(last) ? last : Date.now())).toISOString(),
    wallMs,
    userWaitMs,
    activeMs: wallMs - userWaitMs,
    cost: Math.round(sumBy(agents, (a) => a.cost)),
    // The part of the cost that sent again the context each agent had built since its first call.
    carried: Math.round(sumBy(agents, (a) => a.carried ?? 0)),
    usage,
    turns: sumBy(agents, (a) => a.turns),
    subagents: agents.filter((a) => a.depth > 0).length,
    models: unique(agents.flatMap((a) => a.models ?? [])),
    command: openingCommand(main),
    commands: unique((main.commands ?? []).map((c) => c.name)),
    // A session no command opened has no run: its commits are the whole session's, and it has no `stop`.
    commits: commitsOf(own.flatMap((a) => a.calls ?? []), run?.at ?? -Infinity, run?.until ?? Infinity),
    ...(run ? { stop: run.stop ? { afterMs: Math.max(run.stop.ts - (run.at ?? run.stop.ts), 0), tool: run.stop.tool, question: run.stop.question } : null } : {}),
    skills: unique(agents.flatMap((a) => (a.calls ?? []).filter((c) => c.name === 'Skill' && c.input?.skill).map((c) => String(c.input.skill)))),
    tools: toolsRun(own),
    byHand: byHandOf(profile),
    refusals: refusalsOf(own),
    instructions,
    instructionChars: sumBy(instructions.filter((f) => !f.sub), (f) => f.chars),
    signals: signalsOf(profile).map(({ kind, text }) => ({ kind, text })),
    noted: Boolean(noted),
    ranRetro: ranTheRetro(agents),
    ...(backfill ? { backfill: true } : {}),
  };
}

/** The median of a list of numbers, null when it is empty. */
export function median(list) {
  const s = list.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Sessions a command needs before its change over time is given. */
export const TREND_MIN_SESSIONS = 6;

/**
 * The change between the earliest third of a command's sessions (oldest first) and the
 * latest third, rounded down, as the ratio of their medians minus one (-0.4 is 40% less), for
 * cost and for active time. Null with fewer than `TREND_MIN_SESSIONS` sessions, so that each
 * third holds at least two: with one, a single unusual session would set the change.
 */
export function trend(sessions) {
  if (sessions.length < TREND_MIN_SESSIONS) return null;
  const n = Math.floor(sessions.length / 3);
  const early = sessions.slice(0, n);
  const late = sessions.slice(-n);
  const ratio = (f) => {
    const a = median(early.map(f));
    const b = median(late.map(f));
    return a ? b / a - 1 : null;
  };
  return { sessionsCompared: n, cost: ratio((e) => e.cost), active: ratio((e) => e.activeMs) };
}

/**
 * The share of the sessions' cost that sent again the context their agents had built since
 * their first call (an entry's `carried`), counted over the sessions whose line records it: null
 * when none does, as a line written before the ledger kept it does not.
 */
export function carriedShare(sessions) {
  const kept = sessions.filter((e) => Number.isFinite(e.carried));
  const cost = sumBy(kept, (e) => e.cost);
  return kept.length && cost > 0 ? sumBy(kept, (e) => e.carried) / cost : null;
}

/**
 * The ledger's sessions grouped by the slash command that opened them (its arguments aside):
 * each command's sessions, medians and change over time, the most costly in total first.
 * Sessions opened by a plain message are one group, `command: null`, listed last, with no
 * change.
 */
export function byCommand(entries, { minSessions = 1 } = {}) {
  const groups = new Map();
  for (const e of entries) {
    const k = e.command ?? null;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  const out = [];
  for (const [command, list] of groups) {
    if (list.length < minSessions) continue;
    const sessions = [...list].sort((a, b) => Date.parse(a.endedAt) - Date.parse(b.endedAt));
    out.push({
      command,
      sessions: sessions.length,
      totalCost: sumBy(sessions, (e) => e.cost),
      medianCost: median(sessions.map((e) => e.cost)),
      medianActiveMs: median(sessions.map((e) => e.activeMs)),
      medianWaitMs: median(sessions.map((e) => e.userWaitMs)),
      carriedShare: carriedShare(sessions),
      first: sessions[0].endedAt,
      last: sessions.at(-1).endedAt,
      // Sessions opened by a plain message do no one job, so their change says nothing.
      trend: command === null ? null : trend(sessions),
    });
  }
  return out.sort((a, b) => (a.command === null) - (b.command === null) || b.totalCost - a.totalCost);
}

/** Sessions each side of a split needs before the change across it is given. */
export const SPLIT_MIN_SESSIONS = 2;

/**
 * One command's sessions split at a day (`YYYY-MM-DD`, UTC, the day a fix landed): the
 * sessions that ended before that day against those that ended on it or later, with each
 * side's medians and the change between them (the ratio minus one, as in `trend`). Unlike
 * `trend`, which compares the earliest third with the latest wherever a fix fell, this
 * measures at the fix. The change is null when either side has fewer than
 * `SPLIT_MIN_SESSIONS` sessions, for the same reason as in `trend`.
 */
export function splitAt(sessions, day) {
  const at = Date.parse(`${day}T00:00:00.000Z`);
  const side = (list) => ({
    sessions: list.length,
    medianCost: median(list.map((e) => e.cost)),
    medianActiveMs: median(list.map((e) => e.activeMs)),
  });
  const before = side(sessions.filter((e) => Date.parse(e.endedAt) < at));
  const after = side(sessions.filter((e) => Date.parse(e.endedAt) >= at));
  const ratio = (k) => (before[k] ? after[k] / before[k] - 1 : null);
  const enough = before.sessions >= SPLIT_MIN_SESSIONS && after.sessions >= SPLIT_MIN_SESSIONS;
  return { day, before, after, change: enough ? { cost: ratio('medianCost'), active: ratio('medianActiveMs') } : null };
}

/** Whether `s` is a day as `--split` takes it: `YYYY-MM-DD`, a real date. */
export function isDay(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * The entries the report counts. A session with no turns was interrupted before the model
 * replied: it did none of its command's job, and counted as a session that cost nothing it
 * would pull the command's median down. It stays in the ledger, so a backfill does not add
 * it again. The same holds for a line with no `turns` at all, which the watcher wrote until
 * December 2026 for a session that asked not to be profiled (`quiet: true`).
 */
export const reportable = (entries) => entries.filter((e) => (e.turns ?? 0) > 0);

/** The entries that ended within the last `days` days of `now`. */
export const since = (entries, days, now = Date.now()) => entries.filter((e) => now - Date.parse(e.endedAt) <= days * 864e5);

/**
 * The sessions a backfill profiles: those whose transcript changed in the last `days` days,
 * not yet in the ledger, and not the session the backfill runs in (it has not ended). Oldest
 * first, so the ledger's lines keep the order the sessions ended in.
 *   sessions  [{ id, mtimeMs }], one per main-thread transcript
 */
export function backfillCandidates(sessions, { inLedger = new Set(), current = null, days = 30, now = Date.now() } = {}) {
  return sessions
    .filter((s) => now - s.mtimeMs <= days * 864e5 && !inLedger.has(s.id) && s.id !== current)
    .sort((a, b) => a.mtimeMs - b.mtimeMs)
    .map((s) => s.id);
}

/** An entry as one line of the ledger file. */
export const ledgerLine = (entry) => `${JSON.stringify(entry)}\n`;

/**
 * The ledger file's text → its entries, oldest first by end time. A line that is not a valid
 * entry is skipped; a session listed twice keeps its last line, whose profile covers the whole
 * session. The writer (`withEntry`) keeps one line per session, but a ledger written before it
 * did holds a line for each time a resumed session ended.
 */
export function parseLedger(text) {
  const bySession = new Map();
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e.session === 'string' && typeof e.endedAt === 'string') bySession.set(e.session, e);
    } catch {
      // a torn line (a write cut short) is skipped
    }
  }
  return [...bySession.values()].sort((a, b) => Date.parse(a.endedAt) - Date.parse(b.endedAt));
}

/**
 * The ledger file's text with `entry` written in: one line per session, `entry`'s last. A
 * session that ends again (resumed, then ended) has its earlier line replaced, because its new
 * profile covers the whole session; earlier duplicates of other sessions (from a ledger written
 * before lines were replaced) keep their last line, and torn lines are dropped. With
 * `replace: false` (a backfill, which must not overwrite the watcher's line) the result is null
 * when the session already has a line.
 */
export function withEntry(text, entry, { replace = true } = {}) {
  const last = new Map();
  for (const line of String(text ?? '').split('\n')) {
    try {
      const e = JSON.parse(line);
      if (e && typeof e.session === 'string') {
        last.delete(e.session);
        last.set(e.session, line);
      }
    } catch {
      // a torn line (a write cut short) is dropped
    }
  }
  if (last.has(entry.session) && !replace) return null;
  last.delete(entry.session);
  return [...last.values()].map((l) => `${l}\n`).join('') + ledgerLine(entry);
}

/**
 * The lines of a ledger whose session `keep(id)` accepts, as they were written: what a
 * configuration folder takes from the ledger it once shared with others
 * (tools/ledger/ledgerFile.mjs). A torn line is dropped.
 */
export function migratedLedger(text, keep) {
  const lines = String(text ?? '')
    .split('\n')
    .filter((line) => {
      try {
        const e = JSON.parse(line);
        return Boolean(e) && typeof e.session === 'string' && keep(e.session);
      } catch {
        return false;
      }
    });
  return lines.map((l) => `${l}\n`).join('');
}
