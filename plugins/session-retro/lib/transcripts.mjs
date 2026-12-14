/**
 * Where a project's transcripts are and how to list them, shared by every command
 * that reads them (`profile`, `setup`). `dirs` are the project's transcript folders
 * (`projectContext(...).transcriptDirs`).
 *
 *   <session>.jsonl                          the main thread of a session
 *   <session>/subagents/agent-<id>.jsonl     each subagent, at any depth
 *   <session>/subagents/workflows/<run>/agent-<id>.jsonl
 *                                            each agent a workflow run started (Claude
 *                                            Code's Workflow tool); the run's journal.jsonl
 *                                            beside them is not a transcript
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

/** The main-thread transcripts: [{ id, path, dir, stat }]. */
export function sessionFiles(dirs) {
  const out = [];
  for (const dir of dirs) {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      const path = join(dir, f);
      out.push({ id: f.slice(0, -'.jsonl'.length), path, dir, stat: statSync(path) });
    }
  }
  return out;
}

/** Whether the session `id` has its main-thread transcript in one of `dirs`. */
export function hasTranscript(dirs, id) {
  return dirs.some((dir) => existsSync(join(dir, `${id}.jsonl`)));
}

/**
 * The subagent transcripts of one session (an entry of `sessionFiles`), its workflows'
 * agents included: [{ path, id, workflow }], `workflow` the id of the run that started the
 * agent, or null for a subagent the session or another subagent started.
 */
export function subagentFiles({ dir, id }) {
  const root = join(dir, id, 'subagents');
  const list = (folder, options) => (existsSync(folder) ? readdirSync(folder, options) : []);
  const agentsIn = (folder, workflow) =>
    list(folder)
      .filter((f) => f.startsWith('agent-') && f.endsWith('.jsonl'))
      .map((f) => ({ path: join(folder, f), id: basename(f, '.jsonl').slice('agent-'.length), workflow }));
  const runs = list(join(root, 'workflows'), { withFileTypes: true }).filter((e) => e.isDirectory());
  return [...agentsIn(root, null), ...runs.flatMap((e) => agentsIn(join(root, 'workflows', e.name), e.name))];
}

/** Every transcript, main threads and subagents: [{ path, session, agent }]. */
export function allTranscripts(dirs) {
  const out = [];
  const walk = (dir, sessionId) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path, sessionId ?? e.name);
      else if (e.name.endsWith('.jsonl')) {
        const own = sessionId ?? e.name.slice(0, -'.jsonl'.length);
        out.push({ path, session: own, agent: sessionId ? basename(e.name, '.jsonl').replace(/^agent-/, '') : 'main' });
      }
    }
  };
  for (const dir of dirs) walk(dir, null);
  return out;
}

export const readLines = (path) => readFileSync(path, 'utf8').split('\n');
