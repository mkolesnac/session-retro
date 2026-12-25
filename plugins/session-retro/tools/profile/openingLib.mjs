/**
 * What an agent read before it began its work. Pure.
 *
 * An agent that a command starts often opens by reading the command's docs, one file or one
 * piece of a file to a turn. No other section shows it: each read is fast and none is a repeat,
 * a file read in pieces is a different call each time, and the agent's row holds the whole of
 * its work. It recurs on every run of the command, and what it loaded is sent again on every
 * later call.
 */
import { isAbsolute, resolve } from 'node:path';

/** Calls that begin the agent's work: it hands work out, asks, reports or changes a file. */
const WORK = new Set(['Agent', 'Task', 'AskUserQuestion', 'SubagentHandback', 'SendMessage', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** A note this short may be written between two reads; a longer file is work. */
const NOTE_CHARS = 2000;
/** Turns in a row that read nothing end the opening. */
const QUIET_TURNS = 6;
/** A result shorter than this is a look (a count, a listing), not a read. */
const READ_CHARS = 500;
/** The most characters a token of text holds, as the cost model counts it. */
const CHARS_PER_TOKEN = 4;

const PRINTS = new Set(['cat', 'head', 'tail', 'sed', 'awk', 'less', 'bat', 'nl']);

/** The files a Bash command prints: the path arguments of cat, sed -n, head, tail, awk, less and nl. */
export function printedFiles(command, cwd = null) {
  const files = [];
  const vars = new Map();
  let dir = cwd;
  const place = (p) => (isAbsolute(p) ? p : dir ? resolve(dir, p) : p);
  const words = (s) => [...s.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s"']+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  // A heredoc's body is text, not commands.
  const text = String(command ?? '').replace(/<<-?\s*['"]?(\w+)['"]?([^\n]*)\n[\s\S]*?\n\s*\1(?=\n|$)/g, '<<$1$2');
  // Split at the separators outside quotes; a pipe's later parts read the part before, not a file.
  for (const part of text.match(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^;&\n"'])+/g) ?? []) {
    const first = /^(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^|"'])*/.exec(part)[0];
    const w = words(first).map((x) => x.replace(/\$\{?(\w+)\}?/g, (all, name) => vars.get(name) ?? all));
    while (/^\w+=/.test(w[0] ?? '')) {
      const [name, ...value] = w.shift().split('=');
      // NAME="…" is two words here: the name, then what was quoted.
      vars.set(name, value.join('=') || w.shift() || '');
    }
    if (w[0] === 'cd' && w[1]) dir = place(w[1]);
    if (!PRINTS.has(w[0]) || /<</.test(first) || /(?:^|[^\d&])>/.test(first)) continue;
    if (w[0] === 'sed' && w.some((x) => /^-i/.test(x))) continue;
    for (const x of w.slice(1)) {
      if (!x.startsWith('-') && !/[$*?{}()|<>]/.test(x) && /\.\w{1,8}$/.test(x)) files.push(place(x));
    }
  }
  return [...new Set(files)];
}

/** The files a call read, or null for a call that is no read of one. */
export function filesOf(call, cwd = null) {
  if (call.isError || !((call.resultChars ?? 0) > 0)) return null;
  if (call.name === 'Read' || call.name === 'NotebookRead') {
    const path = call.input?.file_path ?? call.input?.notebook_path;
    return path ? [path] : null;
  }
  if (call.name !== 'Bash') return null;
  const files = printedFiles(call.input?.command, cwd);
  return files.length ? files : null;
}

const endsOpening = (turn, notes) =>
  turn.calls.some((c) => WORK.has(c.name) || (c.name === 'Write' && (notes > 0 || String(c.input?.content ?? '').length > NOTE_CHARS)));

/**
 * The reading an agent opened with, from its model calls in order (`profileTranscript`'s turn
 * log), or null when it read nothing first. It runs from the first call to the last read before
 * the work begins: a call in WORK, a file longer than a note, a second note, or six calls in a
 * row that read nothing.
 *
 *   turns    the calls that read; ms: their time, the model's and the read's
 *   tokens   what they loaded, by how much the context grew
 *   resent   what sending the context again cost on every reading call after the first: what
 *            the same reads made in one turn would not have paid
 *   carried  what the calls after the opening paid to send again what it loaded: at the read
 *            price, or the write price where a call wrote the context to the cache again
 *   later    how many calls those were
 */
export function openingRead(turnLog, cwd = null) {
  const reads = [];
  let notes = 0;
  for (const [k, turn] of turnLog.entries()) {
    if (endsOpening(turn, notes) || k - (reads.at(-1)?.k ?? -1) > QUIET_TURNS) break;
    notes += turn.calls.filter((c) => c.name === 'Write').length;
    const calls = turn.calls.filter((c) => (c.resultChars ?? 0) >= READ_CHARS && filesOf(c, cwd));
    if (calls.length) reads.push({ k, turn, calls });
  }
  if (!reads.length) return null;
  const all = reads.flatMap((r) => r.calls);
  // What a read added to the context is how much the next call's grew: text runs from about
  // 2.5 characters a token (code, other languages) to 4, and what else came with it is left out.
  const tokens = Math.round(reads.reduce((n, r) => {
    const chars = r.calls.reduce((m, c) => m + c.resultChars, 0);
    const grew = (turnLog[r.k + 1]?.context ?? 0) - r.turn.context;
    return n + Math.min(Math.max(grew, chars / CHARS_PER_TOKEN), chars / 2.5);
  }, 0));
  const modelMs = (t) => (t.at !== null && t.requestAt !== null ? Math.max(t.at - t.requestAt, 0) : 0);
  const after = turnLog.slice(reads.at(-1).k + 1);
  const carried = after.reduce((n, t) => {
    const share = t.context ? Math.min(tokens / t.context, 1) : 0;
    const wrote = t.cacheWrite5m + t.cacheWrite1h;
    // A call that wrote more than half its context wrote what the opening loaded with it.
    const price = wrote > t.context / 2 ? (1.25 * t.cacheWrite5m + 2 * t.cacheWrite1h) / wrote : 0.1;
    return n + share * t.context * price;
  }, 0);
  return {
    turns: reads.length,
    ms: reads.reduce((n, r) => n + modelMs(r.turn) + Math.max(0, ...r.calls.map((c) => c.durationMs ?? 0)), 0),
    files: [...new Set(all.flatMap((c) => filesOf(c, cwd)))],
    tokens,
    resent: Math.round(reads.slice(1).reduce((n, r) => n + 0.1 * (r.turn.buckets?.cacheRead ?? 0), 0)),
    carried: Math.round(carried),
    later: after.length,
  };
}
