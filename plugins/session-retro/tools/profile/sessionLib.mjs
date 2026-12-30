/**
 * Pure halves of `profile.mjs` — the transcript readers and the waste
 * detectors, kept free of the filesystem so they can be unit-tested.
 *
 * A Claude Code transcript is JSONL. The lines this module reads:
 *   - `type: 'assistant'` — `message.id`, `message.model`, `message.usage`,
 *     and `message.content[]` blocks, among them `{ type: 'tool_use', id,
 *     name, input }`. One API response is split across several lines (one
 *     per content block) that all repeat the same `message.id` and the same
 *     `usage`, so usage is counted once per `message.id`, never per line.
 *   - `type: 'user'` — `message.content[]` may hold `{ type: 'tool_result',
 *     tool_use_id, content, is_error }`; `content` is a string or a list of
 *     `{ type: 'text', text }` / image blocks. A line with no tool_result and
 *     no `isMeta` is a prompt — a person's message on the main thread, the
 *     brief on a subagent's.
 *   - `type: 'attachment'` with `attachment.type === 'hook_blocking_error'`
 *     — a PreToolUse/Stop hook refused something.
 *   - `type: 'system'` with `subtype === 'compact_boundary'` — a compaction.
 *   - `type: 'attachment'` with `attachment.type === 'instructions'` — the instruction
 *     files loaded (`files[]`: path, type, content); with `'nested_memory'`, one loaded later,
 *     when the agent first touched its folder (`path`, `content`: path, type, content); and a `user` line with `isMeta` — text
 *     Claude Code added: a skill's, which starts "Base directory for this skill: <folder>",
 *     or a slash command's. These are the texts the session was given.
 *   - `type: 'system'` with `subtype === 'between_turns'` — only in a thread `session-retro
 *     import` made into a transcript: from `from` to its timestamp no turn ran, and no message
 *     of the person's ended the wait (a notice did: another thread's message, a pull request's).
 *   - every line carries an ISO `timestamp`.
 */

import { isAbsolute, join } from 'node:path';

import { filesIn, numberedLine, printedMarkdown } from './loadsLib.mjs';
import { openingRead } from './openingLib.mjs';
import { calledName, committedScriptOf, errorNamesCall, isMissingName, programsIn } from './scriptHistoryLib.mjs';

/**
 * Relative price of each usage bucket in "input-token equivalents". These are
 * the ratios Anthropic's list prices have kept across model generations
 * (cache write 5 min 1.25×, 1 h 2×, cache read 0.1×, output 5× the input
 * price), so one number ranks agents and waste by cost without pinning a
 * model's dollar price that will go stale.
 */
export const COST_WEIGHTS = {
  input: 1,
  cacheWrite5m: 1.25,
  cacheWrite1h: 2,
  cacheRead: 0.1,
  output: 5,
};

/**
 * The session to profile: the `--session <id>` flag (`flag`), else SESSION_RETRO_SESSION_ID,
 * else EVAL_SESSION_RETRO_SESSION_ID (an eval case of `claude plugin eval` may only pass
 * variables named EVAL_*, and names its fixture session so), else CLAUDE_CODE_SESSION_ID, the
 * session the command runs in. Null when none is set.
 */
export function sessionToProfile(env, flag = null) {
  return flag || env.SESSION_RETRO_SESSION_ID || env.EVAL_SESSION_RETRO_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || null;
}

/** Whether a string can be a session id: letters, digits and dashes (it names files). */
export const isSessionId = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id);

/** One transcript line → object, or null for a truncated / non-JSON line. */
export function parseLine(line) {
  if (!line || line[0] !== '{') return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** Text of a tool_result's `content` (string or block list); images count as a fixed 1 000 chars. */
export function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b?.type === 'text' ? (b.text ?? '') : b?.type === 'image' ? 'x'.repeat(1000) : ''))
    .join('');
}

/**
 * The words of a prompt line, or null when the line carries none: a tool
 * result, a local-command echo, or only harness-injected reminders. Reminder
 * blocks inside a typed message are cut out so what remains is what was said.
 */
export function promptText(content) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  if (blocks.some((b) => b?.type === 'tool_result')) return null;
  const text = blocks
    .filter((b) => b?.type === 'text')
    .map((b) => String(b.text ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ''))
    .join('\n')
    .trim();
  return text && !text.startsWith('<local-command') ? text : null;
}

/** `usage` → buckets, with the 5 min / 1 h cache-write split when the API reported it. */
export function usageBuckets(usage) {
  const u = usage ?? {};
  const write = u.cache_creation_input_tokens ?? 0;
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const write5m = u.cache_creation ? (u.cache_creation.ephemeral_5m_input_tokens ?? 0) : write;
  return {
    input: u.input_tokens ?? 0,
    cacheWrite5m: write5m,
    cacheWrite1h: write1h,
    cacheRead: u.cache_read_input_tokens ?? 0,
    output: u.output_tokens ?? 0,
  };
}

export function weightedCost(b) {
  return Object.entries(COST_WEIGHTS).reduce((sum, [k, w]) => sum + (b[k] ?? 0) * w, 0);
}

/** The context one model call sent: every input token, cached or not. */
const contextOf = (b) => b.input + b.cacheWrite5m + b.cacheWrite1h + b.cacheRead;

/**
 * What the model calls that followed one message typed after the first cost, and what the same
 * calls would have cost in a fresh session given only that message. `turns` are the calls' turn
 * log entries (`buckets`: their usage), `start` the context of the agent's first call (the
 * starting context: Claude Code's instructions, the project's files, the first message), `before`
 * the context of the last call before the message, `lifetime` the agent's cache lifetime.
 *
 * The context the session had built by then (`carriedIn`: `before` minus `start`) is sent again
 * on each of these calls: read from the cache, or written to it again where the message came
 * after the cache had lapsed. A fresh session sends none of it, but writes its own starting
 * context on its first call. So the fresh figure is the same calls with `carriedIn` taken out of
 * what each read, and the first call's whole remaining context written at the lifetime's price.
 * `freshSaves` is the difference: the most a fresh session could save, and it saves it only where
 * the message's work needed nothing of the session beyond what a line handed over can say
 * (docs/cost-model.md, "A message that needs nothing of the session").
 */
export function followUpCost(turns, { start, before, lifetime = '1h' }) {
  const calls = turns.length;
  const cost = turns.reduce((s, t) => s + t.cost, 0);
  const carriedIn = Math.max(before - start, 0);
  const write = lifetime === '1h' ? COST_WEIGHTS.cacheWrite1h : COST_WEIGHTS.cacheWrite5m;
  let fresh = 0;
  turns.forEach((t, i) => {
    const b = t.buckets;
    if (i === 0) fresh += Math.max(contextOf(b) - carriedIn, 0) * write + b.output * COST_WEIGHTS.output;
    else fresh += weightedCost({ ...b, cacheRead: Math.max(b.cacheRead - carriedIn, 0) });
  });
  return {
    calls,
    context: calls ? Math.round(turns.reduce((s, t) => s + t.context, 0) / calls) : 0,
    carriedIn,
    cost: Math.round(cost),
    freshSaves: calls ? Math.max(Math.round(cost - fresh), 0) : 0,
  };
}

/**
 * What an agent paid to send again, on each model call, the context it had built since its
 * first call, priced as a cache read: the sum over its calls of (that call's context minus the
 * first call's) × the cache-read weight. An agent that starts fresh for each part of its work
 * would not carry the earlier parts, so this is the most that fresh contexts could save, and
 * they save it only where the later work did not need the earlier (docs/cost-model.md, "Sizing
 * long agent runs"). `contexts` are the calls' context sizes, in order.
 */
export function carriedCost(contexts) {
  if (!contexts.length) return 0;
  const start = contexts[0];
  return contexts.reduce((sum, c) => sum + Math.max(c - start, 0), 0) * COST_WEIGHTS.cacheRead;
}

/**
 * What a transcript's model calls cost, in input-token equivalents, and the part of it that
 * sent again the context built since its first call (`carriedCost`): `profileTranscript`'s
 * `cost` and `carried` without the rest of its work, for reading many transcripts. Lines that
 * carry no usage are not parsed.
 */
export function transcriptUsage(lines) {
  const seen = new Set();
  let cost = 0;
  const contexts = [];
  for (const line of lines) {
    if (typeof line === 'string' && !line.includes('"usage"')) continue;
    const o = typeof line === 'string' ? parseLine(line) : line;
    const m = o?.type === 'assistant' ? o.message : null;
    if (!m?.id || !m.usage || seen.has(m.id)) continue;
    seen.add(m.id);
    const b = usageBuckets(m.usage);
    cost += weightedCost(b);
    contexts.push(contextOf(b));
  }
  return { cost, carried: carriedCost(contexts) };
}

/** What a transcript's model calls cost, in input-token equivalents (`transcriptUsage`). */
export const transcriptCost = (lines) => transcriptUsage(lines).cost;

function addBuckets(into, b) {
  for (const k of Object.keys(COST_WEIGHTS)) into[k] = (into[k] ?? 0) + (b[k] ?? 0);
  return into;
}

const emptyBuckets = () => ({ input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 });

/**
 * One transcript (the main session or one subagent) → its profile:
 * usage, turns, context size, tool calls with their result sizes, durations
 * and share of their turn's cost and time, hook blocks, compactions, first prompt.
 */
export function profileTranscript(lines, { loads: withLoads = false } = {}) {
  const seenMessages = new Set();
  const usage = emptyBuckets();
  let turns = 0;
  let maxContext = 0;
  let contextSum = 0;
  const contexts = [];
  const models = new Set();
  const calls = new Map(); // tool_use id → call
  let firstTs = null;
  let lastTs = null;
  let firstPrompt = null;
  const prompts = [];
  const followUps = [];
  const answers = []; // the owner's answers to AskUserQuestion: { ts, words, waitMs }
  let hookBlocks = 0;
  const hookBlockSamples = [];
  let compactions = 0;
  // The time the user took to answer: from the last assistant line to the next prompt they typed.
  let lastAssistantTs = null;
  let promptWaitMs = 0;
  let lastLineTs = null;
  let ended = false; // whether the last line ended the agent's work: a reply that asked for no tool, or its report handed to its parent (SubagentHandback)
  const quiet = []; // stretches of QUIET_MS or more without a line: { from, to, out, idle }
  let replyText = null; // the text of the last reply, until the user answers it
  let toPerson = null; // what a project's thread sent the person with a tool, which is all they see of it: { text, card }
  let betweenTurnsMs = 0;
  const userWaits = []; // each time the session waited on the user, `[from, to]`: before a typed prompt, and while a question was open
  const commands = [];
  const instructionFiles = new Map(); // path → { path, kind, chars }, the last size loaded
  // One entry per model call, for the cache rewrites: when it ended, when its input arrived, what it wrote.
  const turnLog = [];
  const turnById = new Map();
  let lastInputTs = null;
  let pendingAfter = null; // 'human' or 'notice': a prompt that arrived since the last call
  const givenTexts = []; // { source, text }: the instruction files, skills' and slash commands' texts
  let cwd = null; // the working folder of the first line that names one
  let finalText = null; // the last text the model wrote: a subagent's report
  const loads = []; // with `loads`: each instruction text and markdown file, `{ path, how, chars, turn, until }`
  const load = (path, how, text, lineOf) => {
    if (!withLoads) return;
    for (const p of filesIn(path, text, lineOf)) loads.push({ path: isAbsolute(p.path) || !p.bundle || !cwd ? p.path : join(cwd, p.path), how: p.bundle ? 'bundle' : how, chars: p.chars, turn: turnLog.length, until: null });
  };
  let followUp = null; // the prompt typed after the first whose model calls are being counted, and its calls

  for (const line of lines) {
    const o = typeof line === 'string' ? parseLine(line) : line;
    if (!o) continue;
    const ts = o.timestamp ? Date.parse(o.timestamp) : NaN;
    // A subagent's transcript opens with copies of the session's queued commands, each at the
    // time it was queued in the main thread, which can be hours before the agent started: they
    // are no part of when this agent ran.
    const copied = o.type === 'attachment' && o.attachment?.type === 'queued_command';
    if (Number.isFinite(ts) && !copied) {
      if (firstTs === null || ts < firstTs) firstTs = ts;
      if (lastTs === null || ts > lastTs) lastTs = ts;
      if (lastLineTs !== null && ts - lastLineTs >= QUIET_MS) {
        // What ended it: a reply (its tokens say how long it took to write), or a prompt. An agent
        // whose reply had ended, or that a prompt started again, had nothing to do in between.
        // A message from the agent that started it arrives as a meta line.
        const prompt = o.type === 'user' && Boolean(promptText(o.message?.content));
        quiet.push({ from: lastLineTs, to: ts, out: o.type === 'assistant' ? (o.message?.usage?.output_tokens ?? 0) : 0, idle: ended || prompt });
      }
      if (lastLineTs === null || ts > lastLineTs) lastLineTs = ts;
      if (o.type === 'assistant' || o.type === 'user') ended = o.type === 'assistant' ? o.message?.stop_reason === 'end_turn' : handedBack(o.message?.content, calls);
    }

    if (cwd === null && typeof o.cwd === 'string') cwd = o.cwd;
    if (o.type === 'system' && o.subtype === 'between_turns' && Number.isFinite(ts)) {
      const from = Date.parse(o.from);
      if (from < ts) {
        userWaits.push([from, ts]);
        betweenTurnsMs += ts - from;
      }
    }
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      compactions++;
      for (const l of loads) l.until ??= turnLog.length; // the summary took the place of what was loaded
    }
    for (const f of attachedInstructions(o)) {
      instructionFiles.set(f.path, { path: f.path, kind: f.kind, chars: f.text.length });
      if (f.text) givenTexts.push({ source: f.path, text: f.text });
      if (f.text) load(f.path, f.later ? 'attached later' : 'attached', f.text);
    }
    if (o.type === 'attachment' && o.attachment?.type === 'hook_blocking_error') {
      hookBlocks++;
      if (hookBlockSamples.length < 5) {
        const text = String(o.attachment.blockingError?.blockingError ?? o.attachment.content ?? '').slice(0, 160);
        hookBlockSamples.push(`${o.attachment.hookName ?? 'hook'}: ${text}`);
      }
    }

    if (o.type === 'assistant' && o.message) {
      const m = o.message;
      if (Number.isFinite(ts)) lastAssistantTs = ts;
      if (m.model && m.model !== '<synthetic>') models.add(m.model);
      if (m.id && !seenMessages.has(m.id) && m.usage) {
        seenMessages.add(m.id);
        const b = usageBuckets(m.usage);
        addBuckets(usage, b);
        turns++;
        const ctx = contextOf(b);
        contextSum += ctx;
        contexts.push(ctx);
        if (ctx > maxContext) maxContext = ctx;
        const turn = { at: Number.isFinite(ts) ? ts : null, requestAt: lastInputTs ?? (Number.isFinite(ts) ? ts : null), cacheWrite5m: b.cacheWrite5m, cacheWrite1h: b.cacheWrite1h, context: ctx, cost: weightedCost(b), buckets: b, tools: [], calls: [], after: pendingAfter };
        if (followUp) followUp.turns.push(turn);
        turnLog.push(turn);
        turnById.set(m.id, turn);
        lastInputTs = null;
        pendingAfter = null;
      }
      // One response spans several lines: it ended with the last of them.
      const turn = m.id ? turnById.get(m.id) : null;
      if (turn && Number.isFinite(ts) && (turn.at === null || ts > turn.at)) turn.at = ts;
      for (const block of Array.isArray(m.content) ? m.content : []) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          finalText = block.text.slice(0, FINAL_TEXT_CHARS);
          replyText = block.text;
        }
        if (block?.type === 'tool_use') toPerson = sentToPerson(block, toPerson);
        if (block?.type === 'tool_use' && turn) turn.tools.push(block.name);
        if (block?.type === 'tool_use' && block.id && !calls.has(block.id)) {
          calls.set(block.id, {
            id: block.id,
            name: block.name,
            input: block.input ?? {},
            startedAt: Number.isFinite(ts) ? ts : null,
            resultChars: null,
            isError: false,
            errorText: null,
            durationMs: null,
            cost: 0,
            modelMs: 0,
          });
          if (turn) turn.calls.push(calls.get(block.id));
        }
      }
    }

    if (o.type === 'user' && o.message) {
      const content = o.message.content;
      if (Number.isFinite(ts)) lastInputTs = ts;
      if (o.isMeta) {
        const text = typeof content === 'string' ? content : resultText(content);
        const dir = /^Base directory for this skill: (\S+)/.exec(text)?.[1];
        if (text) givenTexts.push({ source: dir ? `skill at ${dir}` : "a slash command's text", text });
        // A meta line may also be a message or a notice: only a text with a heading is a command's.
        if (dir) load(`${dir}/SKILL.md`, 'skill', text);
        else if (withLoads && commands.length && /^#\s/m.test(text)) load(`/${commands.at(-1).name.replace(/^\//, '')} (the command's text)`, 'command', text);
      }
      if (!o.isMeta) {
        const text = promptText(content);
        if (text) {
          if (firstPrompt === null) firstPrompt = text;
          // A background task's notice or another agent's message arrives as a prompt too: the
          // time before it was spent waiting on that, not on the user.
          const human = o.origin?.kind ? o.origin.kind === 'human' : !/^\s*<task-notification>/.test(text);
          // The words alone, when an editor or Claude Code wrapped blocks around them: from the whole text, which the clip may cut inside a block.
          const words = typedWords(text);
          const prompt = { ts: Number.isFinite(ts) ? ts : null, text: text.slice(0, 2000), ...(words !== text ? { words: words.slice(0, 2000) } : {}), ...(human ? {} : { notice: true }) };
          prompts.push(prompt);
          const reply = toPerson?.text ?? replyText;
          const question = !human || !reply ? null : toPerson?.card ? collapse(reply).slice(0, 200) : closingQuestion(reply);
          if (question) prompt.replyTo = question;
          if (human) replyText = toPerson = null;
          // A message typed after the first: the calls it led to, up to the next one typed.
          if (human && turnLog.length) followUp = { prompt, before: turnLog.at(-1).context, turns: [] };
          if (human && followUp) followUps.push(followUp);
          if (turnLog.length) pendingAfter = human || pendingAfter === 'human' ? 'human' : 'notice';
          if (human && lastAssistantTs !== null && Number.isFinite(ts) && ts > lastAssistantTs) {
            promptWaitMs += ts - lastAssistantTs;
            userWaits.push([lastAssistantTs, ts]);
          }
          lastAssistantTs = null;
          const name = human ? commandName(text) : null;
          if (name) commands.push({ ts: Number.isFinite(ts) ? ts : null, name });
        } else if (isLocalCommandOutput(content) && commands.length && !commands.at(-1).local) {
          // A built-in command (/model, /clear) answers at once with its output: not a workflow.
          commands.at(-1).local = true;
        }
      }
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type !== 'tool_result') continue;
        const call = calls.get(block.tool_use_id);
        if (!call) continue;
        call.resultChars = resultText(block.content).length;
        call.isError = Boolean(block.is_error);
        // The owner's answer to a question the model asked: their words, though not a prompt.
        if (call.name === 'AskUserQuestion' && !call.isError) {
          const words = askAnswers(o.toolUseResult, resultText(block.content));
          if (words) answers.push({ ts: Number.isFinite(ts) ? ts : null, words: words.slice(0, 2000), waitMs: call.startedAt !== null && Number.isFinite(ts) ? Math.max(ts - call.startedAt, 0) : null });
        }
        if (withLoads && !call.isError) {
          if (call.name === 'Read' && /\.md$/.test(call.input?.file_path ?? '')) load(call.input.file_path, 'read', resultText(block.content), numberedLine);
          if (call.name === 'Bash' && /\.md\b/.test(call.input?.command ?? '')) {
            const files = printedMarkdown(call.input.command, resultText(block.content), o.cwd ?? cwd);
            for (const f of files ?? []) load(f.path, 'read', f.text);
          }
        }
        if (call.name === 'Bash') {
          const costs = printedModelCosts(resultText(block.content));
          if (costs.length) call.printedCosts = costs;
        }
        // 400, not less: a refusal's reason often follows a long absolute path
        // ("...isolated in the tree <path>, but this command runs awk...").
        if (call.isError) call.errorText = collapse(resultText(block.content)).slice(0, 400);
        if (call.startedAt !== null && Number.isFinite(ts)) call.durationMs = Math.max(ts - call.startedAt, 0);
        if (call.name === 'AskUserQuestion' && call.durationMs > 0) userWaits.push([call.startedAt, ts]);
      }
    }
  }

  // What each call cost: the model call that made it, shared equally among the calls it made.
  // That is what one call fewer saves when its turn goes with it; what its result adds to later
  // turns is not in it.
  for (const turn of turnLog) {
    for (const call of turn.calls) {
      call.cost = turn.cost / turn.calls.length;
      call.modelMs = turn.at !== null && turn.requestAt !== null ? Math.max(turn.at - turn.requestAt, 0) / turn.calls.length : 0;
    }
  }

  // What each message typed after the first cost, and what the same calls would have cost in a
  // fresh session (`followUpCost`): on the prompt itself, for the profile and its JSON.
  const lifetime = turnLog.reduce((s, t) => s + t.cacheWrite1h, 0) > turnLog.reduce((s, t) => s + t.cacheWrite5m, 0) ? '1h' : '5m';
  for (const f of followUps) Object.assign(f.prompt, followUpCost(f.turns, { start: contexts[0] ?? 0, before: f.before, lifetime }));

  // A Bash call that failed on a name that does not exist, and the texts the session was given
  // that name it: the texts are dropped here, only the sources stay on the call.
  for (const call of calls.values()) {
    if (call.name !== 'Bash' || !call.isError || !isMissingName(call.errorText)) continue;
    const name = calledName(call.input?.command);
    if (!name || !errorNamesCall(call.input?.command, call.errorText, name)) continue;
    call.failedName = name;
    call.namedIn = [...new Set(givenTexts.filter((g) => g.text.includes(name)).map((g) => g.source))];
  }

  return {
    usage,
    cost: weightedCost(usage),
    turns,
    maxContext,
    meanContext: turns ? Math.round(contextSum / turns) : 0,
    carried: Math.round(carriedCost(contexts)),
    models: [...models],
    calls: [...calls.values()],
    wallMs: firstTs !== null && lastTs !== null ? lastTs - firstTs : 0,
    firstTs,
    lastTs,
    firstPrompt,
    prompts,
    answers,
    hookBlocks,
    hookBlockSamples,
    compactions,
    promptWaitMs,
    betweenTurnsMs,
    userWaits,
    quiet,
    commands: commands.filter((c) => !c.local),
    instructionFiles: [...instructionFiles.values()],
    cacheRewrites: findCacheRewrites(turnLog),
    opening: openingRead(turnLog, cwd),
    cwd,
    finalText,
    ...(withLoads ? { loads: loads.map(({ turn, until, ...l }) => ({ ...l, price: carryPrice(turnLog.slice(turn, until ?? undefined)) })) } : {}),
  };
}

/** The instruction files an attachment line holds: `[{ path, kind, text, later }]`, `later` for a nested file attached during the work. */
function attachedInstructions(o) {
  const a = o.type === 'attachment' ? o.attachment : null;
  const files = a?.type === 'instructions' && Array.isArray(a.files) ? a.files : a?.type === 'nested_memory' ? [{ ...a.content, path: a.path ?? a.content?.path }] : [];
  return files.filter((f) => typeof f?.path === 'string').map((f) => ({ path: f.path, kind: f.type ?? null, text: String(f.content ?? ''), later: a.type === 'nested_memory' }));
}

/**
 * What one token cost that entered the context before the first of `turns` (a turn log's
 * entries): written to the cache by that call, then sent again on each later one, at the read
 * price, or at the write price where the call wrote more than half its context again.
 */
export function carryPrice(turns) {
  const writePrice = (t) => {
    const wrote = t.cacheWrite5m + t.cacheWrite1h;
    return wrote ? (t.cacheWrite5m * COST_WEIGHTS.cacheWrite5m + t.cacheWrite1h * COST_WEIGHTS.cacheWrite1h) / wrote : COST_WEIGHTS.input;
  };
  return turns.reduce((n, t, i) => n + (i === 0 || t.cacheWrite5m + t.cacheWrite1h > t.context / 2 ? writePrice(t) : COST_WEIGHTS.cacheRead), 0);
}

/** A stretch without a line in one transcript is kept from this length: the least a run's stall lasts (`timelineLib.mjs`). */
const QUIET_MS = 5 * 60e3;

/** Whether a user line is the result of a subagent handing its report to its parent, which ends its work. */
const handedBack = (content, calls) => Array.isArray(content) && content.some((b) => b?.type === 'tool_result' && calls.get(b.tool_use_id)?.name === 'SubagentHandback');

/** The question a reply ends on (its last paragraph holds one), clipped, or null. */
export function closingQuestion(text) {
  const last = String(text ?? '').trim().split(/\n\s*\n/).at(-1);
  const found = last.match(/[^.!?\n]*\?(?=[\s"'”’)*_]|$)/g);
  return found ? collapse(found.at(-1).replace(/^[\s"'“‘(*_-]+/, '')).slice(0, 200) || null : null;
}

/**
 * What the person last got from a thread of a claude.ai project, where a reply's own text
 * reaches no one: the message or the question card this call sends, else `before`. A card's
 * question stands until it is answered, whatever message follows it.
 */
function sentToPerson(block, before) {
  if (/__request_decision$/.test(block.name) && block.input?.question) return { text: String(block.input.question), card: true };
  if (/__post_message$/.test(block.name) && block.input?.text && !before?.card) return { text: String(block.input.text), card: false };
  return before;
}

/** How much of an agent's last text the profile keeps: a report longer than this is compared and searched in its first part. */
export const FINAL_TEXT_CHARS = 20_000;

// ── Model calls outside the transcripts ──────────────────────────────────────

/**
 * How a command's output states what its own model calls cost, the surest first; only the first
 * kind found in an output counts, since a tool that prints a total often prints its parts too:
 *   - the total of the CLI's JSON reply (`"total_cost_usd": 0.67`);
 *   - a `costUsd` field;
 *   - a line with an amount in dollars and cents that also speaks of the API, of tokens or of a
 *     model (`2 reading(s) · $1.34 at API list prices`), short enough to be a tool's summary and
 *     not a paragraph. An amount alone is a product's price.
 */
const TOTAL_FIELD = /\btotal_cost_usd"?\s*[:=]\s*(\d+(?:\.\d+)?)/i;
const COST_FIELD = /\bcost_?usd"?\s*[:=]\s*(\d+(?:\.\d+)?)/i;
const DOLLARS = /\$\s?(\d+\.\d{2,})(?!\d*\s*(?:\/|per\b))/;
const MODEL_WORDS = /\bAPI\b|\btokens?\b|\b(?:claude|opus|sonnet|haiku|gpt|gemini)\b/i;

/** The model costs a command's output states: `[{ usd, line }]`, one for each line that states one. */
export function printedModelCosts(text) {
  const lines = String(text ?? '').split('\n');
  const find = (read) => lines.map((line) => ({ usd: Number(read(line)?.[1]), line: collapse(line).slice(0, 200) })).filter((c) => c.usd > 0);
  for (const read of [(l) => TOTAL_FIELD.exec(l), (l) => COST_FIELD.exec(l), (l) => (l.length <= 200 && MODEL_WORDS.test(l) ? DOLLARS.exec(l) : null)]) {
    const costs = find(read);
    if (costs.length) return costs;
  }
  return [];
}

/**
 * The model calls the session's commands made on their own, by the program that made them. Such
 * a call (a `claude -p` process, a request to an API) is not in the session's transcripts, so no
 * agent's cost holds it; what the command printed is the only trace. Each row is `{ program, calls, usd,
 * ms, least, most }`: the commands that printed a cost, what they printed together, and the
 * cheapest and the dearest of them as `{ usd, line }`. A command that only read a file shows a
 * cost an earlier one printed, and is left out, and so is an amount of four decimals or more that
 * an earlier command printed: no two calls cost the same to that digit. Where a command ran several programs, the cost
 * goes to the one that most of the session's cost-printing commands ran, then to the last named.
 */
export function modelCallsOutside(agents, { roots = [] } = {}) {
  const seen = new Set();
  const isNew = ({ usd }) => {
    if (!/\.\d{4}/.test(String(usd))) return true;
    return !seen.has(usd) && Boolean(seen.add(usd));
  };
  const paid = agents
    .flatMap((a) => a.calls)
    .filter((c) => c.printedCosts)
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
    .map((call) => ({ call, programs: programsIn(call.input?.command, { roots }) }))
    .filter((p) => p.programs.length)
    .map((p) => ({ ...p, costs: p.call.printedCosts.filter(isNew) }))
    .filter((p) => p.costs.length);
  const votes = new Map();
  for (const { programs } of paid) for (const p of programs) votes.set(p, (votes.get(p) ?? 0) + 1);
  const rows = new Map();
  for (const { call, programs, costs } of paid) {
    const program = programs.reduce((best, p) => (votes.get(p) >= votes.get(best) ? p : best));
    const usd = costs.reduce((n, c) => n + c.usd, 0);
    const one = { usd, line: costs.map((c) => c.line).join(' / ').slice(0, 200) };
    const row = rows.get(program) ?? { program, calls: 0, usd: 0, ms: 0, least: one, most: one };
    row.calls++;
    row.usd += usd;
    row.ms += call.durationMs ?? 0;
    if (usd < row.least.usd) row.least = one;
    if (usd > row.most.usd) row.most = one;
    rows.set(program, row);
  }
  return [...rows.values()].filter((r) => r.usd >= 0.005).sort((a, b) => b.usd - a.usd);
}

// ── A cache that expired while the agent waited ──────────────────────────────

/** How long an agent's cache keeps its context after the last call that wrote or read it, by the lifetime its writes carry. */
export const CACHE_LIFETIME_MS = { '5m': 5 * 60_000, '1h': 60 * 60_000 };

/**
 * The calls at which an agent wrote its context to the cache again after a wait longer than
 * the cache lives: the wait between the end of one call and the input that started the next
 * (a tool's result, a person's reply, a notice) is longer than the lifetime its writes carry,
 * and the next call writes at least `minShare` of the context the call before had, and at
 * least `minTokens`. `turns` is `profileTranscript`'s turn log, in order: `{ at, requestAt,
 * cacheWrite5m, cacheWrite1h, context, tools, after }`. The lifetime is the agent's own: an
 * hour when most of what it wrote lived an hour, five minutes otherwise. `extra` is what the
 * rewrite cost beyond reading the same tokens from a warm cache, in input-token equivalents.
 */
export function findCacheRewrites(turns, { minShare = 0.5, minTokens = 10_000 } = {}) {
  const w5 = turns.reduce((s, t) => s + t.cacheWrite5m, 0);
  const w1h = turns.reduce((s, t) => s + t.cacheWrite1h, 0);
  const lifetime = w1h > w5 ? '1h' : '5m';
  const out = [];
  for (let i = 1; i < turns.length; i++) {
    const prev = turns[i - 1];
    const t = turns[i];
    if (prev.at === null || t.requestAt === null) continue;
    const waitMs = t.requestAt - prev.at;
    const written = t.cacheWrite5m + t.cacheWrite1h;
    if (waitMs <= CACHE_LIFETIME_MS[lifetime] || written < minTokens || written < minShare * prev.context) continue;
    out.push({
      at: t.at,
      waitMs,
      lifetime,
      written,
      extra: Math.round(t.cacheWrite5m * (COST_WEIGHTS.cacheWrite5m - COST_WEIGHTS.cacheRead) + t.cacheWrite1h * (COST_WEIGHTS.cacheWrite1h - COST_WEIGHTS.cacheRead)),
      waitedOn: t.after === 'human' || prev.tools.includes('AskUserQuestion') ? 'reply' : t.after === 'notice' ? 'notice' : 'calls',
      tools: prev.tools,
    });
  }
  return out;
}

/**
 * The answer an AskUserQuestion call came back with, as the owner's words: the chosen labels
 * (or what they typed under "Other"), one per question, joined by " · ". Read from the line's
 * `toolUseResult.answers` (question → answer), else from the result's text, `Your questions have
 * been answered: "<question>"="<answer>", …`. Null when neither holds an answer.
 */
export function askAnswers(toolUseResult, text) {
  const map = toolUseResult?.answers;
  if (map && typeof map === 'object') {
    const values = Object.values(map).map((v) => (Array.isArray(v) ? v.join(', ') : String(v ?? ''))).filter(Boolean);
    if (values.length) return values.join(' · ');
  }
  const body = /^Your questions have been answered:\s*/.exec(String(text ?? ''));
  if (!body) return null;
  const rest = String(text).slice(body[0].length);
  const values = [...rest.matchAll(/"(?:[^"\\]|\\.)*"="((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  return values.length ? values.join(' · ') : null;
}

/** The slash command a prompt ran (`/check-feed`, `/session-retro:retro`), or null. */
export function commandName(text) {
  const m = String(text ?? '').match(/<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/);
  return m ? `/${m[1]}` : null;
}

/** A slash command's prompt as it was typed (`/check-feed v3`), or null when the prompt ran none. */
export function commandLine(text) {
  const name = commandName(text);
  if (!name) return null;
  const args = String(text).match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1].replace(/\s+/g, ' ').trim();
  return args ? `${name} ${args}` : name;
}

/**
 * The command that opened the session: the one its first typed prompt ran, after any
 * built-in command (`/model`, `/clear`), which answers at once and starts no work. Null when
 * the session opened with a plain message. `main` is a main thread's profile.
 */
export function openingCommand(main) {
  const real = new Set((main?.commands ?? []).map((c) => `${c.ts}\u0000${c.name}`));
  for (const p of main?.prompts ?? []) {
    const name = commandName(p.text);
    if (!name) return null;
    if (real.has(`${p.ts}\u0000${name}`)) return name;
  }
  return null;
}

/** The prompt Claude Code writes when the person stops a call or a reply ("…for tool use]" for a call). */
export const INTERRUPTED = /^\[Request interrupted by user\b/;

/** The start of the result of a call the person stopped or turned down. */
export const REJECTED = /^The user doesn't want to proceed with this tool use\b/;

/** Whether a shell command makes a git commit. */
export const isCommit = (command) => /(?:^|[\s;&|(])git\s+(?:-[Cc]\s+\S+\s+)*commit\b(?![^;&|\n]*--dry-run)/.test(String(command ?? ''));

/** The git commits among calls (Bash calls that ran `git commit` and did not fail), those started in [`from`, `until`) when given. */
export const commitsOf = (calls, from = -Infinity, until = Infinity) =>
  (calls ?? []).filter((c) => c.name === 'Bash' && !c.isError && isCommit(c.input?.command) && (c.startedAt ?? from) >= from && (c.startedAt ?? from) < until).length;

/**
 * What the person typed, without the blocks Claude Code or an editor wraps around a message
 * (`<ide_opened_file>…</ide_opened_file>`, `<browser_instruction>…</browser_instruction>`); the
 * text as it is when nothing else is left.
 */
export function typedWords(text) {
  const words = String(text ?? '').replace(/<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/g, ' ').trim();
  return words || String(text ?? '');
}

const clip200 = (s) => {
  const t = collapse(s);
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
};

/**
 * How the run of the command that opened the session ended, from its main thread's profile
 * (`profileTranscript`), or null when no slash command opened it. The run lasts from the
 * command's prompt to the next slash command typed, or to the session's end.
 *   command  the opening command (`openingCommand`)
 *   at       when it was typed (ms)
 *   until    when the next slash command was typed (ms), or null when none was
 *   stop     the last call or reply the person stopped during the run, or null when they stopped
 *            none: `{ ts, tool, question }`. `ts` is when the stopped call started, or when the
 *            stop came for a reply stopped as it was written (`tool` null); `question` is the
 *            first question's text when the call asked the person one (AskUserQuestion)
 *   next     what the person typed first after the stop: `{ ts, command, text }`, `command` the
 *            slash command it ran, `text` the words when it ran none; null when nothing followed
 * Texts are clipped to 200 characters.
 */
export function runEnd(main) {
  const command = openingCommand(main);
  if (!command) return null;
  const opened = (main.commands ?? []).find((c) => c.name === command);
  const at = opened?.ts ?? null;
  const from = at ?? -Infinity;
  const until = (main.commands ?? []).find((c) => c !== opened && (c.ts ?? -Infinity) > from)?.ts ?? Infinity;
  const typed = (main.prompts ?? []).filter((p) => !p.notice && Number.isFinite(p.ts));
  const stopped = typed.filter((p) => INTERRUPTED.test(p.text) && p.ts >= from && p.ts < until).at(-1);
  const end = Number.isFinite(until) ? until : null;
  if (!stopped) return { command, at, until: end, stop: null, next: null };
  // The call stopped: its result, the refusal, came with the interrupt or just before it.
  const call =
    (main.calls ?? [])
      .filter((c) => c.isError && REJECTED.test(c.errorText ?? '') && Number.isFinite(c.startedAt) && c.startedAt <= stopped.ts && c.startedAt + (c.durationMs ?? 0) >= stopped.ts - 5000)
      .at(-1) ?? null;
  const question = call?.name === 'AskUserQuestion' && call.input?.questions?.[0]?.question ? clip200(call.input.questions[0].question) : null;
  const after = typed.find((p) => p.ts > stopped.ts && !INTERRUPTED.test(p.text));
  const ran = after ? commandName(after.text) : null;
  return {
    command,
    at,
    until: end,
    stop: { ts: call?.startedAt ?? stopped.ts, tool: call?.name ?? null, question },
    next: after ? { ts: after.ts, command: ran, text: ran ? null : clip200(after.words ?? typedWords(after.text)) } : null,
  };
}

/** Whether a user line is the output of a built-in command. */
function isLocalCommandOutput(content) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  return blocks.some((b) => b?.type === 'text' && /^\s*<local-command-(stdout|stderr)>/.test(String(b.text ?? '')));
}

// ── What makes two tool calls "the same work" ────────────────────────────────

const collapse = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** URL without fragment, trailing slash and tracking params; host lower-cased. */
export function normalizeUrl(raw) {
  try {
    const u = new URL(String(raw).trim());
    u.hash = '';
    for (const p of [...u.searchParams.keys()]) if (/^utm_|^fbclid$|^gclid$/.test(p)) u.searchParams.delete(p);
    let s = `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
    return s;
  } catch {
    return collapse(raw);
  }
}

/** Strip a leading `cd <dir> &&`, env assignments and output redirection so reruns of one command compare equal. */
export function normalizeCommand(cmd) {
  let s = collapse(cmd);
  s = s.replace(/^cd\s+\S+\s*(&&|;)\s*/, '');
  s = s.replace(/^(?:[A-Z_][A-Z0-9_]*=\S+\s+)+/, '');
  s = s.replace(/\s*(?:2>&1|[12]?>>?\s*\S+)\s*/g, ' ');
  s = s.replace(/\s*\|\s*(?:head|tail)(?:\s+-n?\s*\d+|\s+-\d+)?\s*$/, '');
  return collapse(s);
}

/**
 * The identity of a call for duplicate detection: `kind` groups calls that
 * fetch the same thing; null for calls that are not "fetch a fact" work
 * (edits, writes, agent spawns, todo updates…).
 */
export function callKey(call, known = null) {
  const i = call.input ?? {};
  switch (call.name) {
    case 'WebFetch':
      return { kind: 'web-fetch', key: normalizeUrl(i.url) };
    case 'WebSearch':
      return { kind: 'web-search', key: collapse(i.query).toLowerCase() };
    case 'Read':
      return { kind: 'read', key: `${i.file_path}${i.offset ? `@${i.offset}` : ''}${i.pages ? `#${i.pages}` : ''}` };
    case 'Grep':
      return { kind: 'grep', key: `${i.pattern} :: ${i.path ?? '.'} :: ${i.glob ?? ''}` };
    case 'Glob':
      return { kind: 'glob', key: `${i.pattern} :: ${i.path ?? '.'}` };
    case 'Bash': {
      const cmd = normalizeCommand(i.command);
      if (!cmd) return null;
      return { kind: classifyCommand(cmd, known), key: cmd };
    }
    default:
      if (typeof call.name === 'string' && call.name.startsWith('mcp__')) {
        return { kind: 'mcp', key: `${call.name} ${collapse(JSON.stringify(i))}` };
      }
      return null;
  }
}

/**
 * Bash commands sorted by what they cost when repeated. `known` is what
 * `committedScriptOf` takes (`{ scriptDirs, dispatchers, roots }`): a command that
 * runs a committed tool is `bash-script`. Without it that kind is never used.
 */
export function classifyCommand(cmd, known = null) {
  if (/\b(curl|wget)\b/.test(cmd)) return 'bash-fetch';
  if (/\btsc\b.*--noEmit/.test(cmd)) return 'bash-typecheck';
  if (/\bvitest\b|npm (run )?test\b/.test(cmd)) return 'bash-test';
  if (/\bsleep\s+\d/.test(cmd)) return 'bash-sleep';
  if (/\b(pdftotext|pdfinfo|python3?\b.*pdf)/.test(cmd)) return 'bash-pdf';
  if (known && committedScriptOf(cmd, known)) return 'bash-script';
  return 'bash';
}

/**
 * Calls whose key recurs: across ≥ 2 agents, or ≥ 3 times inside one.
 * `agents` is `[{ id, label, calls }]`. Returns groups sorted by the result
 * characters they re-loaded (the context the repetition cost), largest first.
 */
export function findRepeats(agents, { minAgents = 2, minCallsSameAgent = 3, known = null } = {}) {
  const groups = new Map();
  for (const agent of agents) {
    for (const call of agent.calls) {
      const k = callKey(call, known);
      if (!k) continue;
      const id = `${k.kind}\u0000${k.key}`;
      let g = groups.get(id);
      if (!g) {
        g = { kind: k.kind, key: k.key, calls: 0, agents: new Map(), resultChars: 0, durationMs: 0 };
        groups.set(id, g);
      }
      g.calls++;
      g.agents.set(agent.id, (g.agents.get(agent.id) ?? 0) + 1);
      g.resultChars += call.resultChars ?? 0;
      g.durationMs += call.durationMs ?? 0;
    }
  }
  const out = [];
  for (const g of groups.values()) {
    const maxInOne = Math.max(...g.agents.values());
    if (g.agents.size < minAgents && maxInOne < minCallsSameAgent) continue;
    // The first call of each key was needed; what repeats is the rest.
    const firstShare = g.calls ? g.resultChars / g.calls : 0;
    out.push({
      kind: g.kind,
      key: g.key,
      calls: g.calls,
      agentCount: g.agents.size,
      agents: [...g.agents.entries()].map(([id, n]) => ({ id, n })),
      resultChars: g.resultChars,
      repeatedChars: Math.round(g.resultChars - firstShare),
      durationMs: g.durationMs,
    });
  }
  return out.sort((a, b) => b.repeatedChars - a.repeatedChars || b.calls - a.calls);
}

/**
 * Runs of the same failing call (same key, is_error) inside one agent — a
 * session retrying something that will not change, or fighting a hook.
 */
export function findErrorLoops(agent, { minRun = 3, known = null } = {}) {
  const loops = [];
  const byKey = new Map();
  for (const call of agent.calls) {
    if (!call.isError) continue;
    const k = callKey(call, known) ?? { kind: call.name, key: collapse(JSON.stringify(call.input)).slice(0, 200) };
    const id = `${k.kind}\u0000${k.key}`;
    byKey.set(id, { ...k, n: (byKey.get(id)?.n ?? 0) + 1 });
  }
  for (const v of byKey.values()) if (v.n >= minRun) loops.push(v);
  return loops.sort((a, b) => b.n - a.n);
}

/** Per-tool totals across agents: calls, errors, result characters, time. */
export function toolTotals(agents) {
  const t = new Map();
  for (const agent of agents) {
    for (const c of agent.calls) {
      const row = t.get(c.name) ?? { name: c.name, calls: 0, errors: 0, resultChars: 0, durationMs: 0 };
      row.calls++;
      if (c.isError) row.errors++;
      row.resultChars += c.resultChars ?? 0;
      row.durationMs += c.durationMs ?? 0;
      t.set(c.name, row);
    }
  }
  return [...t.values()].sort((a, b) => b.resultChars - a.resultChars);
}

/**
 * Word-shingle overlap between two texts (Jaccard over 8-word windows) —
 * used to spot sibling subagents briefed with near-identical prompts, which
 * is how overlapping verification usually starts.
 */
export function briefOverlap(a, b, size = 8) {
  const shingles = (s) => {
    const w = collapse(s).toLowerCase().split(' ');
    const set = new Set();
    for (let i = 0; i + size <= w.length; i++) set.add(w.slice(i, i + size).join(' '));
    return set;
  };
  const A = shingles(a);
  const B = shingles(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * An error message with its absolute paths replaced by `<path>`, so one
 * refusal raised from different trees or files reads the same and the reason
 * after the path stays inside the grouping prefix.
 */
export function errorKeyText(text) {
  return text
    .replace(/\/(?:[^\s/,;:'"()]+\/)+[^\s,;:'"()]*/g, '<path>')
    .replace(/\(the variable [^)]*\)/g, '(the variable …)');
}

/**
 * The hook that refused a call, from the error the call came back with, or null when no hook
 * did. Claude Code names the hook's command in brackets (`PreToolUse:Bash hook error: [bash
 * .claude/hooks/guard.sh]: ...`): the hook is the script file the command runs, from its
 * `.claude/` folder on where it has one, so a checkout's or a variable's path does not split
 * one hook in two; a command that names no script file is the hook itself. Without brackets it is the first
 * word of the message.
 */
export function refusingHook(errorText) {
  const m = /\bPreToolUse:\S+ hook error: (?:\[(.+?)\]: |([\w./-]+))/.exec(String(errorText ?? ''));
  if (!m) return null;
  if (!m[1]) return m[2];
  const files = m[1].match(/[^\s"'=]+\.(?:mjs|cjs|js|ts|py|sh)(?=$|[\s"'])/g);
  if (!files) return collapse(m[1]).slice(0, 80);
  const file = files.at(-1);
  return file.includes('.claude/') ? file.slice(file.indexOf('.claude/')) : file.replace(/^\.\//, '');
}

/**
 * Errors grouped by their message, paths normalized, across every agent — a
 * hook refusal or a tool failure the session kept running into with different
 * inputs, which `findErrorLoops` (same input) cannot see. The prefix is long
 * enough to keep each refusal's own reason ("...but this command runs awk...",
 * "...is too complex to verify..."): one guard with several causes is several
 * groups, never one line that invites one cause for all of them.
 */
export function findRepeatedErrors(agents, { minCount = 2, prefix = 160 } = {}) {
  const groups = new Map();
  for (const agent of agents) {
    for (const c of agent.calls) {
      if (!c.isError || !c.errorText) continue;
      const key = `${c.name}: ${errorKeyText(c.errorText).slice(0, prefix)}`;
      const g = groups.get(key) ?? { key, n: 0, agents: new Set() };
      g.n++;
      g.agents.add(agent.id);
      groups.set(key, g);
    }
  }
  return [...groups.values()]
    .filter((g) => g.n >= minCount)
    .map((g) => ({ key: g.key, n: g.n, agentCount: g.agents.size }))
    .sort((a, b) => b.n - a.n);
}

// ── Checks run again ─────────────────────────────────────────────────────────

/** The tools that start a subagent with a brief (`input.prompt`). */
export const SPAWN_CALLS = ['Agent', 'Task'];

/** The tools that change a file, and where each keeps the file and the text it writes. */
export const EDIT_CALLS = {
  Edit: (i) => [i.file_path, i.new_string],
  Write: (i) => [i.file_path, i.content],
  MultiEdit: (i) => [i.file_path, Array.isArray(i.edits) ? i.edits.at(-1)?.new_string : null],
  NotebookEdit: (i) => [i.notebook_path, i.new_source],
};

/** How often a report says something failed: the words "fail", "fails", "failed", "failure", "failing". */
export const failCount = (text) => (text === null ? null : (String(text).match(/\bfail(?:s|ed|ures?|ing)?\b/gi) ?? []).length);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a report names an edit: `section` when it names the file and, within a few words
 * after it, the section's title or its number (`§4`, `section 4`) where the heading is
 * numbered; `file` when it names only the file; `no` when it names neither. In a list of
 * several files with their sections, a section counts for the file it follows, not for one
 * named before that.
 */
export function namesEdit(report, file, section) {
  const base = String(file ?? '').split('/').pop();
  if (!report || !base || !report.includes(base)) return 'no';
  if (!section) return 'file';
  const n = /^(\d+)[.)]?\s/.exec(section)?.[1];
  const title = section.replace(/^\d+[.)]?\s*/, '').trim();
  const near = `${escapeRe(base)}(?:(?!\\w\\.[a-z]{2,4}\\b)[^\\n]){0,60}?`;
  if (title.length >= 3 && new RegExp(`${near}${escapeRe(title)}`, 'i').test(report)) return 'section';
  if (n && new RegExp(`${near}(?:§\\s*${n}|section\\s+${n})(?!\\d)`, 'i').test(report)) return 'section';
  return 'file';
}

/**
 * Agents started again with the same brief by one agent: a check run again. For each brief
 * started twice or more (`input.prompt`, whitespace collapsed), every run after the first: its
 * report beside the run before's (the subagent's last text: the same, or how its count of
 * "fail" words moved), what the agent that started them edited in between (the edit calls
 * from the run before's start to this one's), the heading each edit falls under, and whether
 * the run's report names it. `agents` is the profile's (`calls`, `spawnToolUseId`,
 * `finalText`, `cost`); `headingOf(file, text)` gives the heading over `text` in the file as it
 * is now, or null. An edit a later edit wrote over is looked up by the text that replaced it.
 * Groups come sorted by what their runs after the first cost, the largest first.
 */
export function findChecksRunAgain(agents, { headingOf = () => null } = {}) {
  const bySpawn = new Map(agents.filter((a) => a.spawnToolUseId).map((a) => [a.spawnToolUseId, a]));
  const report = (agent) => (agent?.finalText ? collapse(agent.finalText) : null);
  const groups = [];
  for (const parent of agents) {
    const edits = parent.calls
      .filter((c) => EDIT_CALLS[c.name] && !c.isError && c.startedAt !== null)
      .map((c) => {
        const [file, text] = EDIT_CALLS[c.name](c.input ?? {});
        return { at: c.startedAt, file, text, old: c.input?.old_string ?? null };
      })
      .filter((e) => e.file);
    // The text an edit wrote, as the file holds it now: a later edit may have written over it.
    const latest = (e) => {
      let text = e.text;
      for (const later of edits) if (later.at >= e.at && later.file === e.file && later.old && text && later.old === text) text = later.text;
      return text;
    };
    const byBrief = new Map();
    for (const c of parent.calls) {
      if (!SPAWN_CALLS.includes(c.name) || typeof c.input?.prompt !== 'string' || !c.input.prompt.trim()) continue;
      const k = collapse(c.input.prompt);
      byBrief.set(k, [...(byBrief.get(k) ?? []), c]);
    }
    for (const [brief, calls] of byBrief) {
      if (calls.length < 2) continue;
      const runs = calls.map((c) => ({ call: c, agent: bySpawn.get(c.id) ?? null })).sort((a, b) => (a.call.startedAt ?? 0) - (b.call.startedAt ?? 0));
      const again = runs.slice(1).map((cur, i) => {
        const prev = runs[i];
        const [before, after] = [report(prev.agent), report(cur.agent)];
        const between = edits.filter((e) => e.at >= (prev.call.startedAt ?? -Infinity) && e.at < (cur.call.startedAt ?? Infinity));
        const edited = new Map();
        for (const e of between) {
          const section = headingOf(e.file, latest(e)) ?? null;
          const k = `${e.file}\u0000${section}`;
          if (!edited.has(k)) edited.set(k, { file: e.file, section, named: namesEdit(cur.agent?.finalText ?? null, e.file, section) });
        }
        return {
          run: i + 2,
          at: cur.call.startedAt,
          agent: cur.agent?.id ?? null,
          cost: cur.agent?.cost ?? 0,
          sameReport: before !== null && after !== null ? before === after : null,
          fails: [failCount(before), failCount(after)],
          edited: [...edited.values()],
        };
      });
      groups.push({
        parent: parent.id,
        label: calls[0].input.description ?? null,
        brief: brief.slice(0, 300),
        runs: runs.length,
        cost: runs.reduce((n, r) => n + (r.agent?.cost ?? 0), 0),
        againCost: again.reduce((n, r) => n + r.cost, 0),
        again,
      });
    }
  }
  return groups.sort((a, b) => b.againCost - a.againCost);
}

/**
 * The heading a text falls under in a Markdown file: the last heading line (`#` to `######`)
 * before the text's first appearance in `content`, without its `#` marks, or null when the
 * text is not in it or no heading comes before it.
 */
export function headingIn(content, text) {
  if (typeof content !== 'string' || typeof text !== 'string' || !text) return null;
  const at = content.indexOf(text);
  if (at < 0) return null;
  const before = content.slice(0, at).split('\n');
  for (let i = before.length - 1; i >= 0; i--) {
    const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(before[i]);
    if (m) return m[1];
  }
  return null;
}

// ── A run that spans several sessions ────────────────────────────────────────

/**
 * Of the run manifests (`[{ path, mtimeMs, sessions }]`, the files the settings'
 * `runManifests` globs matched), the one that lists `sessionId` among more than
 * one session; the newest by modification time when several do, the later path
 * on a tie. Returns `{ path, sessions }` or null. A manifest whose `sessions` is
 * not an array of strings is ignored.
 */
export function selectRun(manifests, sessionId) {
  const spanning = manifests
    .map((m) => ({ ...m, sessions: Array.isArray(m.sessions) ? m.sessions.filter((x) => typeof x === 'string') : [] }))
    .filter((m) => m.sessions.length > 1 && m.sessions.includes(sessionId))
    .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || (a.path < b.path ? 1 : -1));
  return spanning.length ? { path: spanning[0].path, sessions: spanning[0].sessions } : null;
}
