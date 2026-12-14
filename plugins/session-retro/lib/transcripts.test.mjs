import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { cleanup, tempDir } from '../tests/helpers.mjs';
import { hasTranscript, subagentFiles } from './transcripts.mjs';

afterAll(cleanup);

describe('hasTranscript', () => {
  test('finds a session by its main-thread transcript in any of the folders, and nowhere else', () => {
    const a = tempDir();
    const b = tempDir();
    writeFileSync(join(b, 'abc.jsonl'), '');
    mkdirSync(join(a, 'def', 'subagents'), { recursive: true });
    writeFileSync(join(a, 'def', 'subagents', 'agent-1.jsonl'), '');
    expect(hasTranscript([a, b], 'abc')).toBe(true);
    expect(hasTranscript([a], 'abc')).toBe(false);
    expect(hasTranscript([a, b], 'def')).toBe(false);
    expect(hasTranscript([], 'abc')).toBe(false);
  });
});

describe('subagentFiles', () => {
  test('lists a session\'s subagents and each workflow run\'s agents, without the run\'s journal', () => {
    const dir = tempDir();
    const sub = join(dir, 'abc', 'subagents');
    const run = join(sub, 'workflows', 'wf_one');
    mkdirSync(run, { recursive: true });
    for (const f of [join(sub, 'agent-a1.jsonl'), join(sub, 'agent-a1.meta.json'), join(run, 'agent-b1.jsonl'), join(run, 'agent-b1.meta.json'), join(run, 'journal.jsonl')]) writeFileSync(f, '');
    expect(subagentFiles({ dir, id: 'abc' })).toEqual([
      { path: join(sub, 'agent-a1.jsonl'), id: 'a1', workflow: null },
      { path: join(run, 'agent-b1.jsonl'), id: 'b1', workflow: 'wf_one' },
    ]);
    expect(subagentFiles({ dir, id: 'no-subagents' })).toEqual([]);
  });
});
