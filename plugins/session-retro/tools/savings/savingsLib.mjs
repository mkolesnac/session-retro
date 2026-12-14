/**
 * The pure half of `session-retro savings`: what a job cost while sessions did it by hand, and
 * from that and the session ledger, what a recorded fix has saved since.
 *
 * Two sessions of one command are not alike (one audits a small area, the next a large one),
 * so a fix is not measured by comparing sessions' totals. It is measured by the job it took
 * over:
 *
 *   saved = jobs replaced × (what a job cost by hand − what the same work costs with the tool)
 *
 * - A job is one session's worth of the work, however many calls it took. Calls are no
 *   measure: a tool that is cheap to call is called far more than the work it replaced.
 * - The jobs replaced are capped at the rate at which sessions did the job by hand before the
 *   fix: a session that uses the tool for something nobody did before has saved nothing.
 * - The work is held at what it was before: a job's runs by hand, priced at what a run of the
 *   tool costs now.
 *
 * Every figure is a range. Its low end takes off the sessions that still did the job by hand
 * and uses the cheaper earlier jobs (the 25th percentile); its high end uses the dearer ones (the 75th).
 */
import { normalizeUrl } from '../profile/sessionLib.mjs';

/** The version of a record's shape. */
export const FIX_VERSION = 1;

/** The file the fixes are recorded in, in the project's user state folder. */
export const FIXES_FILE = 'fixes.jsonl';

const sumBy = (list, f) => list.reduce((s, x) => s + (f(x) ?? 0), 0);

/** The `q` quantile (0 to 1) of a list of numbers, between its neighbours; null when it is empty. */
export function quantile(list, q) {
  const s = list.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  const at = (s.length - 1) * q;
  const i = Math.floor(at);
  return s[i] + ((s[i + 1] ?? s[i]) - s[i]) * (at - i);
}

const callTime = (c) => (c.durationMs ?? 0) + (c.modelMs ?? 0);

/** Whether `text` names the file `name`: as a whole file name, not as the end of another's. */
function namesFile(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (text.match(new RegExp(`(?<![\\w.-])${escaped}(?![\\w-]|\\.\\w)`, 'g')) ?? []).length;
}

/**
 * What one session spent on a job by hand: `{ cost, ms, runs }`, or null when none of its calls
 * wrote a script of the job. `scripts` are the throwaway scripts of the job the session wrote
 * (`{ agent, name, ts }`), `callsOf(agent)` an agent's calls as the profiler reads them. A
 * script's calls are the one that wrote it and, for a script kept in a file, every later call of
 * the same agent that names the file: its runs, its corrections, the ones that failed.
 */
export function jobByHand(scripts, callsOf) {
  const used = new Map(); // call id → { call, runs }
  for (const s of scripts) {
    const calls = callsOf(s.agent) ?? [];
    const wrote = calls.find((c) => c.startedAt === s.ts && (c.name === 'Write' || c.name === 'Bash'));
    if (!wrote) continue;
    const inline = !/\.\w+$/.test(s.name); // "node heredoc", "python3 -c": written and run in one call
    if (inline) {
      used.set(wrote.id, { call: wrote, runs: 1 });
      continue;
    }
    for (const c of calls) {
      if (c !== wrote && (c.startedAt ?? 0) < s.ts) continue;
      const n = namesFile(Object.values(c.input ?? {}).filter((v) => typeof v === 'string').join('\n'), s.name);
      if (!n) continue;
      // A Bash call that names the file runs it, but the one that writes it only when it names it again.
      const runs = c.name === 'Bash' && (c !== wrote || n > 1) ? 1 : 0;
      used.set(c.id, { call: c, runs: Math.max(runs, used.get(c.id)?.runs ?? 0) });
    }
  }
  if (!used.size) return null;
  const all = [...used.values()];
  return { cost: Math.round(sumBy(all, (u) => u.call.cost)), ms: Math.round(sumBy(all, (u) => callTime(u.call))), runs: Math.max(sumBy(all, (u) => u.runs), 1) };
}

const URL_RE = /\bhttps?:\/\/[^\s'"`<>()|;&]+(?:&[^\s'"`<>()|;&]+)*/g;

/** The outside pages a call fetched: a WebFetch's, or a Bash call's with curl or wget. */
export function pagesFetched(call) {
  if (call.name === 'WebFetch') return call.input?.url ? [normalizeUrl(call.input.url)] : [];
  const cmd = call.name === 'Bash' ? String(call.input?.command ?? '') : '';
  return /\b(?:curl|wget)\b/.test(cmd) ? [...new Set((cmd.match(URL_RE) ?? []).map(normalizeUrl))] : [];
}

/** Whether a page is at `prefix` or under it (`https://maps.example.org/feed` holds `/feed/v3`, not `/feeds`). */
export function isUnder(page, prefix) {
  const p = normalizeUrl(prefix);
  return page === p || (page.startsWith(p) && /^[/?]/.test(page.slice(p.length)));
}

/**
 * What one session spent on fetching pages under `prefix` again: the fetches of a page by its
 * second agent and after, when several agents each fetched it. `{ cost, ms, runs }`, or null when
 * no page was fetched by two agents. `agents` are `[{ id, calls }]`.
 */
export function repeatedFetches(agents, prefix) {
  const pages = new Map();
  for (const a of agents) {
    for (const c of a.calls) {
      const at = pagesFetched(c).filter((p) => isUnder(p, prefix));
      for (const p of at) {
        const g = pages.get(p) ?? { agents: new Set(), calls: [] };
        g.agents.add(a.id);
        // a command that fetched several pages shares its cost among them
        g.calls.push({ at: c.startedAt ?? 0, cost: (c.cost ?? 0) / at.length, ms: callTime(c) / at.length });
        pages.set(p, g);
      }
    }
  }
  const again = [...pages.values()].filter((g) => g.agents.size > 1).flatMap((g) => g.calls.sort((a, b) => a.at - b.at).slice(1));
  return again.length ? { cost: Math.round(sumBy(again, (c) => c.cost)), ms: Math.round(sumBy(again, (c) => c.ms)), runs: again.length } : null;
}

/** The text of the fixes file → its records, oldest first; a tool or hook recorded again keeps its last record. */
export function parseFixes(text) {
  const by = new Map();
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const f = JSON.parse(line);
      if (!f || typeof f.at !== 'string' || (typeof f.tool !== 'string' && typeof f.hook !== 'string')) continue;
      const key = fixKey(f);
      by.delete(key);
      by.set(key, f);
    } catch {
      // a torn line (a write cut short) is skipped
    }
  }
  return [...by.values()];
}

export const fixKey = (f) => (f.tool ? `tool ${f.tool}` : `hook ${f.hook}`);

/**
 * The ledger's sessions a fix can have helped: those that started after it was recorded, with
 * the tools they ran on record (a line written before the ledger kept them says nothing).
 */
export const sessionsAfter = (entries, at) => entries.filter((e) => Array.isArray(e.tools) && e.startedAt && Date.parse(e.startedAt) >= Date.parse(at));

/**
 * What a recorded fix has done since: for a hook, how many calls it refused and in how many
 * sessions; for a tool, the jobs it replaced and the cost and agent time saved, each `[low, high]`.
 *   entries  the ledger's reportable entries
 */
export function savingOf(fix, entries) {
  const after = sessionsAfter(entries, fix.at);
  if (fix.hook) {
    const hits = after.map((e) => (e.refusals ?? []).find((r) => r.hook === fix.hook)?.calls ?? 0).filter(Boolean);
    return { hook: fix.hook, at: fix.at, sessions: after.length, sessionsRefused: hits.length, refusals: sumBy(hits, (n) => n) };
  }
  const { jobs, sessions, kind } = fix.before;
  const uses = after.map((e) => e.tools.find((t) => t.tool === fix.tool)).filter((t) => t?.calls);
  const byHand = after.filter((e) => (e.byHand ?? []).includes(fix.tool)).length;
  const expected = (jobs.length / Math.max(sessions, 1)) * after.length;
  const most = Math.min(uses.length, expected);
  const least = Math.max(Math.min(uses.length, expected - byHand), 0);
  const range = (old, now) => {
    const run = quantile(uses.map(now), 0.5) ?? 0;
    // A fetch made again is gone when one fetch is shared, and is a run of the tool when each agent runs it.
    const perJob = (runsCost) => jobs.map((j) => j[old] - (runsCost ? j.runs * run : 0));
    const low = quantile(perJob(true), 0.25);
    const high = quantile(perJob(kind !== 'fetch'), 0.75);
    return [Math.round((low < 0 ? most : least) * low), Math.round((high < 0 ? least : most) * high)];
  };
  const none = !uses.length;
  return {
    tool: fix.tool,
    at: fix.at,
    sessions: after.length,
    used: uses.length,
    byHand,
    before: { kind, jobs: jobs.length, sessions, medianCost: quantile(jobs.map((j) => j.cost), 0.5), medianMs: quantile(jobs.map((j) => j.ms), 0.5) },
    jobs: [least, most],
    cost: none ? [0, 0] : range('cost', (t) => t.cost / t.calls),
    ms: none ? [0, 0] : range('ms', (t) => t.ms / t.calls),
  };
}
