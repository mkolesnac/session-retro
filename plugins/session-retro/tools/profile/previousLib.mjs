/**
 * The pure half of `session-retro profile --previous`: which session came before this one.
 *
 * A long session's retro is cheapest from a fresh session: each of its turns there sends a
 * small context, where in the long session each sends the whole of it. So the owner types
 * `/clear` and then starts the retro, which profiles the session the `/clear` ended: `profile`
 * with neither flag does so by itself when the session it runs in did nothing before the retro
 * (`retroFirst`), as there is nothing else in it to profile.
 *
 * The session watcher's hooks link the two (tools/watch/watch.mjs). `/clear` ends one session
 * and starts another with a new id: the SessionEnd hook gets the old id with `reason` "clear",
 * and the SessionStart hook the new one with `source` "clear". Each keeps a line in
 * `watch/clears.jsonl` under the project's user state folder, `{ event: "end" | "start",
 * session, at }`. No doc says in which order the two hooks run, and each runs in a process of
 * its own, so neither waits for the other: the link is made when it is read, as the end nearest
 * the start, within `LINK_MS`.
 *
 * Without a link (the session was opened afresh, or the plugin option `watch` is off), the
 * session before is the newest other session of the project that ended before this one began,
 * with the others that ended within `CLOSE_MS` of it: two sessions run side by side (in two
 * worktrees, say) leave the choice to the owner.
 */
import { promptText } from './sessionLib.mjs';

/** A start and an end further apart than this are not one `/clear`. */
export const LINK_MS = 60_000;
/** Sessions that ended this close before the one picked could be the one meant. */
export const CLOSE_MS = 15 * 60_000;
/** Lines of `clears.jsonl` older than this are dropped when a session starts. */
export const CLEARS_MAX_AGE_MS = 14 * 864e5;
/** How far a session's first line may come after the newest other's last and still be after it. */
const SLACK_MS = 5_000;

/** One line of `clears.jsonl`. */
export const clearLine = (event, session, at) => `${JSON.stringify({ event, session, at })}\n`;

/** The lines of `clears.jsonl`, the ones that cannot be read left out. */
export function parseClears(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    try {
      const c = JSON.parse(line);
      if ((c?.event === 'end' || c?.event === 'start') && typeof c.session === 'string' && Number.isFinite(c.at)) out.push(c);
    } catch {
      // a line cut short by a crash: not a clear
    }
  }
  return out;
}

/** The clears still worth keeping at `now`. */
export const keptClears = (clears, now) => clears.filter((c) => now - c.at <= CLEARS_MAX_AGE_MS);

/** The session the `/clear` that started `current` ended, `{ session, at }`, or null. */
export function clearedBefore(clears, current) {
  const start = clears.filter((c) => c.event === 'start' && c.session === current).at(-1);
  if (!start) return null;
  const ends = clears
    .filter((c) => c.event === 'end' && c.session !== current && Math.abs(c.at - start.at) <= LINK_MS)
    .sort((a, b) => Math.abs(a.at - start.at) - Math.abs(b.at - start.at));
  return ends.length ? { session: ends[0].session, at: ends[0].at } : null;
}

/**
 * The session before `current`. `sessions` are the project's, `{ id, firstAt, lastAt,
 * firstPrompt }` (`transcriptSpan`). Returns `{ session, how: "clear" | "newest", at, close }`,
 * `close` the sessions that ended within `CLOSE_MS` before a `newest` pick; null when there is
 * no other session.
 */
export function previousSession({ current, clears, sessions, now = Date.now() }) {
  const others = sessions.filter((s) => s.id !== current);
  const linked = clearedBefore(clears, current);
  if (linked && others.some((s) => s.id === linked.session)) return { session: linked.session, how: 'clear', at: linked.at, close: [] };
  const began = sessions.find((s) => s.id === current)?.firstAt ?? now;
  const ended = others.filter((s) => Number.isFinite(s.lastAt) && s.lastAt <= began + SLACK_MS).sort((a, b) => b.lastAt - a.lastAt);
  if (!ended.length) return null;
  const [pick, ...rest] = ended;
  return { session: pick.id, how: 'newest', at: pick.lastAt, close: rest.filter((s) => pick.lastAt - s.lastAt <= CLOSE_MS).map((s) => s.id) };
}

/**
 * When a transcript began and ended, and its first prompt, from its first and last lines:
 * `head` and `tail` are its first and last few kilobytes (the whole text for a small one), so
 * a session of hundreds of megabytes is not read whole. A line cut by the window is skipped.
 */
export function transcriptSpan(head, tail) {
  const lines = (text) => String(text ?? '').split('\n').map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  }).filter(Boolean);
  const at = (o) => Date.parse(o?.timestamp ?? '');
  const first = lines(head);
  const firstAt = first.map(at).find(Number.isFinite) ?? null;
  const lastAt = lines(tail).map(at).filter(Number.isFinite).at(-1) ?? null;
  const prompt = first.find((o) => o.type === 'user' && !o.isMeta && o.message && promptText(o.message.content));
  return { firstAt, lastAt, firstPrompt: prompt ? promptText(prompt.message.content) : null };
}

const RETRO_SKILL = /^session-retro:retro$/;

/** Whether a tool call is the retro's own: its skill started, or a `session-retro` command. */
const retroCall = (block) =>
  (block.name === 'Skill' && RETRO_SKILL.test(String(block.input?.skill ?? ''))) || (block.name === 'Bash' && /^\s*session-retro\b/.test(String(block.input?.command ?? '')));

/**
 * Whether the session whose transcript starts with `head` (its first few hundred kilobytes) did
 * nothing before the retro began: the retro's command is typed, or its skill or a
 * `session-retro` command is called, before any other tool call. False where the head shows
 * neither, as in a session too long for the retro's start to be in it.
 */
export function retroFirst(head) {
  for (const l of String(head ?? '').split('\n')) {
    let o;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (o?.type === 'user' && !o.isMeta && /<command-name>\/session-retro:retro<\/command-name>/.test(promptText(o.message?.content) ?? '')) return true;
    if (o?.type !== 'assistant' || !Array.isArray(o.message?.content)) continue;
    const calls = o.message.content.filter((b) => b?.type === 'tool_use');
    if (calls.length) return calls.every(retroCall);
  }
  return false;
}
