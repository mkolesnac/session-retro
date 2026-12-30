/**
 * The pure half of `session-retro import`: the messages of a claude.ai project's thread, as the
 * `list_events` tool returns them, made into the transcript files the profiler reads.
 *
 * The Claude of a project's thread runs outside the machine its commands run on, so no
 * transcript of it is there. The tool returns the thread's messages in pages, newest first:
 *
 *   {"ccr": {"data": [event, …], "first_id", "last_id", "has_more"}}
 *
 * An event is `{ created_at, <kind>: { uuid, internal_anthropic_catchall: { … } } }`. The kinds read
 * here (the rest is progress and housekeeping):
 *   assistant  one content block of a model call, with `message` as a transcript has it, but its
 *              `usage.output_tokens` is what had been written when the block began: too few
 *   user       a tool's result, a subagent's brief (both with `message`), or a message that
 *              started or joined a turn (`inbound_origin`, `wake_envelope`: who wrote what)
 *   result     the end of a turn: `usage`, the turn's own calls summed, and `modelUsage`, every
 *              call of the thread so far, subagents included, summed per model
 *   system     `task_started` (a subagent: its type, its description, the call that started it)
 *              and `compact_boundary`
 *   internal_anthropic_catchall  with `notification`, a notice that started a turn
 * A subagent's messages carry `parent_tool_use_id`, the call that started it.
 *
 * `modelUsage` is what makes the import checkable: the calls in hand must add up to it.
 */

/** The kinds of event kept; every other kind says nothing the profile reads. */
const KEPT = new Set(['assistant', 'user', 'result', 'system', 'internal_anthropic_catchall']);
const SYSTEM_KEPT = new Set(['init', 'task_started', 'compact_boundary']);

const isUuid = (s) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(s ?? ''));

/**
 * One saved answer of `list_events` → `{ firstId, more, ids, events }`, `more` whether the tool
 * says there are others beyond this page, `events` flat: `{ id, kind, at, …the event's fields }`.
 * The file may hold a line or a tag around the JSON. Null when it holds no such answer.
 */
export function parsePage(text) {
  const s = String(text ?? '');
  const from = s.indexOf('{"ccr"');
  if (from < 0) return null;
  let page;
  try {
    page = JSON.parse(s.slice(from, s.lastIndexOf('}') + 1)).ccr;
  } catch {
    return null;
  }
  if (!Array.isArray(page?.data) || !page.data.length) return null;
  const all = page.data.map((e) => {
    const kind = Object.keys(e).find((k) => k !== 'created_at');
    const body = e[kind] ?? {};
    const fields = body.internal_anthropic_catchall ?? body;
    return { ...fields, id: body.uuid ?? fields.uuid ?? `${kind} ${e.created_at} ${fields.request_id ?? ''}`, kind, at: Date.parse(e.created_at) };
  });
  return {
    firstId: page.first_id ?? all[0].id,
    more: Boolean(page.has_more),
    from: all[0].at,
    to: all.at(-1).at,
    ids: all.map((e) => e.id),
    events: all.filter((e) => KEPT.has(e.kind) && (e.kind !== 'system' || SYSTEM_KEPT.has(e.subtype)) && (e.kind !== 'internal_anthropic_catchall' || e.notification)),
  };
}

/** The session's id, the one its commands see as CLAUDE_CODE_SESSION_ID, or null. */
export const sessionOf = (page) => page.events.find((e) => isUuid(e.session_id))?.session_id ?? null;

/**
 * `state` with a page added: `{ from, to, cursor, begun, ids, events }`, one unbroken stretch of
 * the thread. `cursor` is the id to ask for what came before it, `begun` whether the tool said
 * that nothing did. A page that neither shares an event with the stretch nor ends before it
 * leaves a gap (a thread that went on since an earlier import): the stretch starts again from it.
 */
export function addPage(state, page) {
  const fresh = { from: page.from, to: page.to, cursor: page.firstId, begun: !page.more, ids: page.ids, events: page.events };
  if (!state) return fresh;
  const known = new Set(state.ids);
  const shares = page.ids.some((id) => known.has(id));
  if (!shares && page.to > state.from) return fresh;
  const earlier = page.from < state.from;
  const added = page.events.filter((e) => !known.has(e.id));
  return {
    from: Math.min(state.from, page.from),
    to: Math.max(state.to, page.to),
    cursor: earlier ? page.firstId : state.cursor,
    begun: earlier ? !page.more : state.begun,
    ids: [...state.ids, ...page.ids.filter((id) => !known.has(id))],
    events: [...(earlier ? added : state.events), ...(earlier ? state.events : added)].sort((a, b) => a.at - b.at),
  };
}

const contextTokens = (u) => (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);

/** What a `result` says the thread's calls came to so far: `{ context, output: model → tokens }`. */
function reported(result) {
  let context = 0;
  const output = new Map();
  for (const [model, u] of Object.entries(result.modelUsage ?? {})) {
    context += (u.inputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0) + (u.cacheReadInputTokens ?? 0);
    output.set(model, u.outputTokens ?? 0);
  }
  return { context, output };
}

const hasToolResult = (e) => Array.isArray(e.message?.content) && e.message.content.some((b) => b?.type === 'tool_result');
/** A message that started or joined a turn of the main thread: no tool's result, no subagent's brief. */
const isPrompt = (e) => (e.kind === 'user' && Boolean(e.message) && !e.parent_tool_use_id && !hasToolResult(e)) || e.kind === 'internal_anthropic_catchall';

/**
 * How the calls in hand compare with what the thread's last finished turn says all its calls
 * came to, in context tokens (the output is not in the messages): `{ reported, held, summaries,
 * compactions }`. A compaction's summary is a model call too, and in no message: `summaries` is
 * the context the thread had at each, about what that call read. Null while no turn has finished.
 */
export function account(events) {
  const last = events.findLastIndex((e) => e.kind === 'result');
  if (last < 0) return null;
  const calls = new Map();
  for (const e of events.slice(0, last)) if (e.kind === 'assistant' && e.message?.id) calls.set(e.message.id, contextTokens(e.message.usage));
  const compacted = events.slice(0, last).filter((e) => e.kind === 'system' && e.subtype === 'compact_boundary');
  return {
    reported: reported(events[last]).context,
    held: [...calls.values()].reduce((a, b) => a + b, 0),
    summaries: compacted.reduce((n, e) => n + (e.compact_metadata?.pre_tokens ?? 0), 0),
    compactions: compacted.length,
  };
}

/**
 * Whether the stretch reaches back to the thread's start: the tool said so, or it opens with a
 * message before any model call, and its first finished turn says the thread's calls so far are
 * the ones in hand.
 */
export function reachesStart(state) {
  if (state.begun) return true;
  const call = state.events.findIndex((e) => e.kind === 'assistant');
  const prompt = state.events.findIndex(isPrompt);
  if (prompt < 0 || (call >= 0 && call < prompt)) return false;
  const first = state.events.findIndex((e) => e.kind === 'result');
  if (first < 0) return false;
  const a = account(state.events.slice(0, first + 1));
  return a.held + a.summaries >= a.reported;
}

/** Roughly how much a model wrote in a block, in characters; thinking comes without its text, only with its time. */
const written = (e) =>
  (e.message.content ?? []).reduce((n, b) => n + (b?.type === 'tool_use' ? JSON.stringify(b.input ?? {}).length : (b?.text?.length ?? 0)), 0) + ((e.thinking_duration_ms ?? 0) / 1000) * 200;

/**
 * The output tokens of each model call, by message id: a message says only what had been written
 * when it began, but each finished turn says what its own calls wrote together, and what all
 * calls had by then, which leaves its subagents'. Each sum is shared out over its calls by how
 * much each wrote. The calls after the last finished turn keep the figure they came with.
 */
export function outputTokens(events) {
  const out = new Map();
  let calls = new Map();
  let before = new Map();
  const share = (list, total) => {
    const sum = list.reduce((n, c) => n + c.partial, 0);
    if (total <= sum) return;
    const chars = list.reduce((n, c) => n + c.chars, 0);
    for (const c of list) out.set(c.id, c.partial + Math.round((total - sum) * (chars ? c.chars / chars : 1 / list.length)));
  };
  for (const e of events) {
    if (e.kind === 'assistant' && e.message?.id) {
      const c = calls.get(e.message.id) ?? { id: e.message.id, sub: Boolean(e.parent_tool_use_id), model: e.message.model, partial: e.message.usage?.output_tokens ?? 0, chars: 0 };
      c.chars += written(e);
      calls.set(c.id, c);
      if (!out.has(c.id)) out.set(c.id, c.partial);
    }
    if (e.kind !== 'result') continue;
    const all = [...calls.values()];
    const own = e.usage?.output_tokens ?? 0;
    const now = reported(e).output;
    // Only the models the messages name: a side call of Claude Code's own is in no message.
    const spent = [...new Set(all.map((c) => c.model))].reduce((n, m) => n + Math.max((now.get(m) ?? 0) - (before.get(m) ?? 0), 0), 0);
    share(all.filter((c) => !c.sub), own);
    share(all.filter((c) => c.sub), spent - own);
    before = now;
    calls = new Map();
  }
  return out;
}

const entities = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const unescaped = (s) => s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(lt|gt|quot|apos|amp));/gi, (_, d, x, n) => (n ? entities[n.toLowerCase()] : String.fromCodePoint(d ? Number(d) : parseInt(x, 16))));
const textOf = (content) => (typeof content === 'string' ? content : (Array.isArray(content) ? content : []).map((b) => b?.text ?? '').join('\n'));

/**
 * Who a message is from and its words: `{ from: "person" | "notice" | "context", text }`. The
 * person's words come wrapped in the project's markup, often beside notes; `context` is text the
 * project gives the thread without asking anything of it.
 */
export function sender(e) {
  if (e.kind === 'internal_anthropic_catchall') return { from: 'notice', text: String(e.notification?.content ?? '') };
  const text = textOf(e.message.content);
  const typed = (e.wake_envelope?.messages ?? []).filter((m) => m.from === 'human' && m.trust === 'principal' && m.trigger !== false && m.body).map((m) => m.body);
  if (typed.length) return { from: 'person', text: typed.join('\n\n') };
  if (e.inbound_origin === 'hearth_human') {
    const said = [...text.matchAll(/<message\b[^>]*\bfrom="human"[^>]*>([\s\S]*?)<\/message>/g)].map((m) => unescaped(m[1]));
    return { from: 'person', text: said.join('\n\n') || text };
  }
  if (e.isSynthetic) return { from: e.shouldQuery === false || /^Base directory for this skill: /.test(text) ? 'context' : 'notice', text };
  return { from: /^\s*<(?:wake|relay|coordinator-relay|cross-session-message|system-note|task-notification)\b/.test(text) ? 'notice' : 'person', text };
}

const iso = (ms) => new Date(ms).toISOString();

/**
 * The thread as transcript lines: `{ main: [line], agents: [{ id, meta, lines }] }`, objects in
 * the shape `profileTranscript` reads (tools/profile/sessionLib.mjs), and one kind of line no
 * transcript of Claude Code has: `{ type: "system", subtype: "between_turns", from, timestamp }`,
 * the time from a turn's end to the next turn when no message of the person's ended it.
 */
export function toTranscript(events) {
  const output = outputTokens(events);
  const cwd = events.find((e) => e.kind === 'system' && e.subtype === 'init')?.cwd;
  // The last block of each turn ended it.
  const ends = new Set();
  let last = null;
  for (const e of events) {
    if (e.kind === 'assistant' && !e.parent_tool_use_id) last = e;
    if (e.kind === 'result' && last) {
      ends.add(last.id);
      last = null;
    }
  }

  const main = [];
  const agents = new Map(); // the call that started it → { id, meta, lines }
  const agentOf = (e) => {
    const call = e.parent_tool_use_id ?? e.tool_use_id;
    if (!agents.has(call)) agents.set(call, { id: null, meta: { toolUseId: call }, lines: [] });
    const a = agents.get(call);
    a.id ??= e.task_id ?? e.agent_id ?? null;
    a.meta.agentType ??= e.subagent_type;
    a.meta.description ??= e.kind === 'system' ? e.description : e.task_description;
    if (Number.isFinite(e.spawn_depth)) a.meta.spawnDepth = e.spawn_depth;
    return a;
  };
  let turnEnd = null; // when the last turn ended, until the next begins
  for (const e of events) {
    const at = Number.isFinite(Date.parse(e.timestamp ?? '')) ? Date.parse(e.timestamp) : e.at;
    if (e.kind === 'result') {
      turnEnd ??= at; // a result of no calls ends nothing
      continue;
    }
    if (e.kind === 'system') {
      if (e.subtype === 'task_started' && e.tool_use_id) agentOf(e);
      if (e.subtype === 'compact_boundary') main.push({ type: 'system', subtype: 'compact_boundary', timestamp: iso(at) });
      continue;
    }
    if (isPrompt(e)) {
      const { from, text } = sender(e);
      if (!text.trim()) continue;
      if (from !== 'context') {
        if (from === 'notice' && turnEnd !== null && at > turnEnd) main.push({ type: 'system', subtype: 'between_turns', from: iso(turnEnd), timestamp: iso(at) });
        turnEnd = null;
      }
      main.push({ type: 'user', timestamp: iso(at), cwd, ...(from === 'context' ? { isMeta: true } : { origin: { kind: from === 'person' ? 'human' : 'notice' } }), message: { role: 'user', content: text } });
      continue;
    }
    if ((e.kind !== 'assistant' && e.kind !== 'user') || !e.message) continue;
    const sub = Boolean(e.parent_tool_use_id);
    let message = e.message;
    if (e.kind === 'assistant') {
      if (!sub && turnEnd !== null) {
        if (at > turnEnd) main.push({ type: 'system', subtype: 'between_turns', from: iso(turnEnd), timestamp: iso(at) });
        turnEnd = null;
      }
      message = { ...message, usage: { ...message.usage, output_tokens: output.get(message.id) ?? message.usage?.output_tokens ?? 0 }, ...(ends.has(e.id) ? { stop_reason: 'end_turn' } : {}) };
    }
    const answers = e.tool_use_result?.answers;
    (sub ? agentOf(e).lines : main).push({ type: e.kind, timestamp: iso(at), cwd, message, ...(answers ? { toolUseResult: { answers } } : {}) });
  }

  // A subagent that another one started: the call that started it is in that one's lines.
  const started = new Map();
  for (const a of agents.values()) for (const l of a.lines) for (const b of l.type === 'assistant' ? (l.message.content ?? []) : []) if (b?.type === 'tool_use') started.set(b.id, a);
  const list = [...agents.values()].filter((a) => a.lines.length);
  for (const a of list) a.id = String(a.id ?? a.meta.toolUseId).replace(/[^A-Za-z0-9_-]/g, '');
  for (const a of list) {
    const parent = started.get(a.meta.toolUseId);
    if (parent?.id) a.meta.parentAgentId = parent.id;
  }
  return { main, agents: list };
}
