/**
 * The pure half of `session-retro watch`: from a finished session's profile, whether it is
 * worth a retro and why; the note the watcher keeps; which of the lint's broken names are new;
 * the message the next session shows.
 *
 * A session is worth a retro only on a signal of avoidable work, the kind the retro itself
 * looks for (skills/retro/SKILL.md, Step 4: "a cost driver earns a proposal only when the
 * profile shows avoidable work"). Size alone is not one: a large session whose cost was the
 * work gets no note, as a retro of it would propose nothing.
 */
import { commandLine, findErrorLoops, findRepeatedErrors, findRepeats, typedWords } from '../profile/sessionLib.mjs';

/** The tools that start a subagent: an agent that waited on them past its cache's lifetime coordinated from the wrong place. */
export const SPAWN_TOOLS = ['Agent', 'Task'];

/** The call kinds that reach outside the project: one fetched by several agents is work done twice. */
export const OUTSIDE_KINDS = ['web-fetch', 'web-search', 'bash-fetch', 'mcp', 'bash-pdf'];

/** The thresholds of each signal. */
export const THRESHOLDS = {
  /** Agents that fetched the same outside page, search or service. */
  fetchAgents: 2,
  /** Times one subagent description was started. */
  spawns: 2,
  /** Runs of one brief that returned the report of the run before, after edits it does not name. */
  sameChecks: 2,
  /** The same failing call, in one agent. */
  errorLoop: 3,
  /** The same error or hook refusal, across the session. */
  repeatedError: 3,
  /** Earlier sessions that wrote the same kind of throwaway script. */
  scriptSessions: 3,
};

/** How long a note is kept before it is dropped unshown. */
export const NOTE_MAX_AGE_DAYS = 14;

/** At most this many notes are shown when a session starts. */
export const NOTES_SHOWN = 3;

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Whether the session ran the retro: a watcher note about a retro would be about the retro itself. */
export function ranTheRetro(agents) {
  return agents.some((a) =>
    a.calls.some(
      (c) => (c.name === 'Skill' && /(^|:)retro$/.test(String(c.input?.skill ?? '')) && String(c.input?.skill).startsWith('session-retro')) ||
        (c.name === 'Bash' && /\bsession-retro\s+profile\b/.test(String(c.input?.command ?? ''))),
    ),
  );
}

/**
 * The signals of avoidable work in a profile (`{ agents, scripts }`, as `session-retro profile`
 * writes its JSON): [{ kind, key, text }], strongest first, empty when there is none. `key` is
 * what the signal is about (the page, the subagent, the failing call) without the counts in
 * `text`, which differ from one run of a job to the next.
 */
export function signalsOf({ agents, scripts = null, rechecks = [] }, t = THRESHOLDS) {
  const out = [];
  for (const r of findRepeats(agents)) {
    if (OUTSIDE_KINDS.includes(r.kind) && r.agentCount >= t.fetchAgents) {
      out.push({ kind: 'repeated-fetch', key: r.key, text: `${r.agentCount} agents fetched the same ${r.kind === 'web-search' ? 'search' : 'source'} (${clip(r.key, 80)})` });
    }
  }
  // A workflow's agents are left out: their label comes from its script, where a loop or a
  // panel of judges gives several agents one label on purpose.
  const spawned = new Map();
  for (const a of agents.slice(1).filter((s) => !s.workflow)) {
    const k = String(a.label ?? '').toLowerCase().trim();
    if (k) spawned.set(k, { label: spawned.get(k)?.label ?? a.label, n: (spawned.get(k)?.n ?? 0) + 1 });
  }
  // A check started again with one brief whose runs returned the report of the run before,
  // after edits whose sections their reports do not name: the edit did not reach what the
  // check checks. It says more than the respawn of the same label, which it replaces.
  const checked = new Set();
  for (const g of rechecks ?? []) {
    const same = (g.again ?? []).filter((r) => r.sameReport && r.edited?.length && r.edited.every((e) => e.named !== 'section')).length;
    if (same < t.sameChecks) continue;
    const name = g.label ?? g.brief;
    checked.add(String(name ?? '').toLowerCase().trim());
    out.push({ kind: 'check-again', key: String(name ?? '').toLowerCase().trim(), text: `the check "${clip(name, 60)}" ran ${g.runs} times with one brief, and ${same} of its runs returned the report of the run before after edits it does not name` });
  }
  for (const [key, s] of spawned) if (s.n >= t.spawns && !checked.has(key)) out.push({ kind: 'respawn', key, text: `the subagent "${clip(s.label, 60)}" was started ${s.n} times` });
  // An agent that waited on agents it started longer than its cache lives, and wrote its whole
  // context again: the profile's own minimums (findCacheRewrites) decide, with no share of the
  // session, since the rewrite is a small share wherever many agents do the work. A wait on
  // the user's reply, a notice or a slow tool is not this signal.
  for (const a of agents) {
    for (const r of a.cacheRewrites ?? []) {
      const spawned = (r.tools ?? []).filter((name) => SPAWN_TOOLS.includes(name)).length;
      if (r.waitedOn !== 'calls' || !spawned) continue;
      const who = a.id === 'main' ? 'the main thread' : `the subagent "${clip(a.label, 60)}"`;
      out.push({ kind: 'cache-rewrite', key: who, text: `${who} waited ${Math.round(r.waitMs / 60_000)} minutes on ${spawned === 1 ? 'an agent' : `${spawned} agents`} it started, longer than its cache lives, and wrote its context (${Math.round(r.written / 1000)}k tokens) to the cache again` });
    }
  }
  for (const a of agents) {
    for (const l of findErrorLoops(a, { minRun: t.errorLoop })) out.push({ kind: 'error-loop', key: l.key, text: `the same failing call ran ${l.n} times (${clip(l.key, 80)})` });
  }
  for (const e of findRepeatedErrors(agents, { minCount: t.repeatedError })) out.push({ kind: 'repeated-error', key: e.key, text: `the same error came back ${e.n} times (${clip(e.key, 80)})` });
  for (const g of scripts?.groups ?? []) {
    if ((g.earlierSessions?.length ?? 0) >= t.scriptSessions) out.push({ kind: 'script-again', key: g.names?.join(', '), text: `a throwaway script (${clip(g.names?.join(', '), 50)}) that ${g.earlierSessions.length} earlier sessions also wrote` });
  }
  for (const r of scripts?.externalRepeats ?? []) {
    if (r.currentCalls) out.push({ kind: 'input-again', key: `${r.script} ${r.target}`, text: `${r.script} fetched ${clip(r.target, 60)} again, as ${r.sessions} sessions did` });
  }
  return out;
}

/** The note kept for a session worth a retro, or null when it is not one. */
export function noteFor(profile, { endedAt = Date.now() } = {}) {
  if (ranTheRetro(profile.agents)) return null;
  const signals = signalsOf(profile);
  if (!signals.length) return null;
  const first = profile.agents[0];
  // The words typed first: a session started from an editor or the browser opens with a block
  // Claude Code sends ahead of them (a file opened, the browser's instructions), the same for
  // every such session, which would name the note and make different jobs one finding. A slash
  // command as it was typed, its name and arguments: its markup is cut before the arguments.
  return { session: profile.session, endedAt, firstPrompt: clip(commandLine(first?.firstPrompt) ?? typedWords(first?.firstPrompt), 100), signals };
}

/**
 * What makes two notes one finding: the same words typed first and the same signals about the
 * same things, as a job that runs every night leaves. Null for a note without a first message.
 */
function findingOf(note) {
  if (!note.firstPrompt) return null;
  return JSON.stringify([note.firstPrompt, [...new Set(note.signals.map((s) => `${s.kind} ${s.key ?? s.text}`))].sort()]);
}

/**
 * Which of the kept notes to show now, and which to drop: a note is shown once, never to the
 * session it is about, and dropped unshown after `NOTE_MAX_AGE_DAYS`, or when `visible(id)`
 * says its session's transcript is not in the transcripts this session can read (another
 * configuration folder's session, or one Claude Code has deleted): the retro it suggests
 * could not find the session. Newest first. Notes of one finding (`findingOf`) are shown as
 * one, the newest, with the others in its `older`: a nightly job would otherwise fill every
 * start with its own notes, and push another session's past its age unshown.
 */
export function notesToShow(notes, { now = Date.now(), current = null, visible = () => true } = {}) {
  const maxAge = NOTE_MAX_AGE_DAYS * 864e5;
  const drop = notes.filter((n) => now - n.endedAt > maxAge || !visible(n.session));
  const live = notes.filter((n) => !drop.includes(n) && n.session !== current).sort((a, b) => b.endedAt - a.endedAt);
  const findings = new Map();
  for (const n of live) {
    const key = findingOf(n) ?? n;
    if (findings.has(key)) findings.get(key).older.push(n);
    else findings.set(key, { ...n, older: [] });
  }
  return { show: [...findings.values()].slice(0, NOTES_SHOWN), drop };
}

/** At most this many broken names are shown when a session starts; the lint lists the rest. */
export const BROKEN_NAMES_SHOWN = 5;

/** What makes a broken name the same one again: its kind, its file and the name, not its line, which moves. */
export const brokenKey = (f) => `${f.kind} ${f.file} ${f.name}`;

/**
 * Which of the lint's broken names (`session-retro lint`, tools/lint/lintLib.mjs) to show at the
 * next start: the certain ones not shown before. `shown` are the keys shown already; `keep` is
 * the part of them still broken, so a name fixed and broken again later is shown again.
 */
export function newBrokenNames(broken, shown = []) {
  const certain = broken.filter((f) => f.certain);
  const now = new Set(certain.map(brokenKey));
  const before = new Set(shown);
  return { fresh: certain.filter((f) => !before.has(brokenKey(f))), keep: shown.filter((k) => now.has(k)) };
}

const day = (ts) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ');

/**
 * What a session start shows: `systemMessage` for the person, `additionalContext` for Claude,
 * the SessionStart hook's JSON output. `shown` are the notes about earlier sessions, `broken`
 * the lint's new broken names. Null when there is nothing to show.
 */
export function startMessage(shown, broken = []) {
  if (!shown.length && !broken.length) return null;
  const person = [];
  const claude = [];
  if (shown.length) {
    const lines = shown.map(
      (n) => `- ${n.session} (ended ${day(n.endedAt)} UTC${n.firstPrompt ? `, first message "${n.firstPrompt}"` : ''}${n.older?.length ? `; the newest of ${n.older.length + 1} sessions with this first message and the same findings` : ''}): ${n.signals.slice(0, 3).map((s) => s.text).join('; ')}`,
    );
    const head = shown.length === 1 ? 'session-retro: an earlier session looks worth a retro.' : `session-retro: ${shown.length} earlier sessions look worth a retro.`;
    person.push(head, ...lines, 'To look, ask Claude for a retro of that session (by its id). Or ignore this: the note is not shown again.');
    claude.push(
      `${head} The session-retro watcher profiled it when it ended and found avoidable work:`,
      ...lines,
      'Do not run the retro on your own. If the user asks for it, start the skill session-retro:retro for that session: it profiles an earlier session with `session-retro profile --session <id>`.',
    );
  }
  if (broken.length) {
    const lines = broken.slice(0, BROKEN_NAMES_SHOWN).map((f) => `- ${f.line ? `${f.file}:${f.line}` : f.file} names ${f.name}: ${f.reason}`);
    if (broken.length > BROKEN_NAMES_SHOWN) lines.push(`- and ${broken.length - BROKEN_NAMES_SHOWN} more, which \`session-retro lint\` lists`);
    const head = broken.length === 1 ? "session-retro: a line in the project's instructions names something that is not there." : `session-retro: ${broken.length} lines in the project's instructions name something that is not there.`;
    person.push(head, ...lines, 'Every session that follows such a line fails on it. Ask Claude to correct it, or ignore this: it is not shown again.');
    claude.push(
      `${head} The session-retro lint found it when the last session ended:`,
      ...lines,
      'Do not edit these on your own. If the user asks, correct each line to the name the project uses now; `session-retro lint` lists them all.',
    );
  }
  return {
    systemMessage: person.join('\n'),
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: claude.join('\n') },
  };
}

/**
 * Whether the session runs with no person to read a note: `claude -p`, a scheduled job, an
 * Agent SDK program. Claude Code says so in CLAUDE_CODE_SESSION_ATTENDED (`0`; `1` with a
 * person there), which its documentation does not mention. Where it is not set, an entrypoint
 * named `sdk-...` decides. The entrypoint alone would not do: a `claude -p` started from
 * inside another session inherits that session's.
 */
export function isUnattended(env) {
  const attended = String(env.CLAUDE_CODE_SESSION_ATTENDED ?? '').trim();
  if (attended) return attended === '0';
  return /^sdk-/.test(env.CLAUDE_CODE_ENTRYPOINT ?? '');
}

/**
 * Whether the plugin option `watch` is off. Claude Code gives a plugin's hooks each option of
 * the plugin's `userConfig` as `CLAUDE_PLUGIN_OPTION_<KEY>`; unset means the default, on.
 */
export function watchIsOff(env) {
  return /^(false|0|off|no)$/i.test(String(env.CLAUDE_PLUGIN_OPTION_WATCH ?? '').trim());
}
