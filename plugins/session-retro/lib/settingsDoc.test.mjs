/**
 * docs/settings.md documents every key of the settings schema: one heading per key, the
 * key in code font (`## `scriptDirs``). A key added to the schema without a heading fails here.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { PLUGIN_ROOT } from '../tests/helpers.mjs';
import { loadSchema } from './config.mjs';

const doc = readFileSync(join(PLUGIN_ROOT, 'docs', 'settings.md'), 'utf8');

/** The keys the doc has a heading for. */
export function documentedKeys(text) {
  return [...text.matchAll(/^#{2,4}\s+`([^`]+)`\s*$/gm)].map((m) => m[1]);
}

describe('docs/settings.md', () => {
  test('has a heading for every key of the schema (the editor hint $schema aside)', () => {
    const keys = Object.keys(loadSchema().properties).filter((k) => k !== '$schema');
    const documented = documentedKeys(doc);
    for (const key of keys) expect(documented, `no heading for \`${key}\``).toContain(key);
  });

  test('has no heading for a key the schema does not have', () => {
    const keys = Object.keys(loadSchema().properties);
    for (const key of documentedKeys(doc)) expect(keys, `\`${key}\` is not in the schema`).toContain(key);
  });

  test('names each key\'s default and how setup detects it', () => {
    for (const key of Object.keys(loadSchema().properties).filter((k) => !['$schema', 'version'].includes(k))) {
      const start = doc.indexOf(`## \`${key}\``);
      const section = doc.slice(start, doc.indexOf('\n## ', start + 1) === -1 ? undefined : doc.indexOf('\n## ', start + 1));
      expect(section, key).toMatch(/\nDefault:/);
      expect(section, key).toMatch(/How `setup` detects it/);
    }
  });

  test('the example in the doc is a valid settings file', async () => {
    const { validateSettings } = await import('./config.mjs');
    const json = /```json\n([\s\S]*?)```/.exec(doc)[1];
    expect(validateSettings(JSON.parse(json))).toEqual([]);
  });

  test('lists the environment variables the commands read', () => {
    for (const name of ['CLAUDE_CODE_SESSION_ID', 'SESSION_RETRO_PROJECTS_DIR']) expect(doc).toContain(`\`${name}\``);
  });
});
