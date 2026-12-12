import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { cleanup, tempDir } from '../tests/helpers.mjs';
import { hasTranscript } from './transcripts.mjs';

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
