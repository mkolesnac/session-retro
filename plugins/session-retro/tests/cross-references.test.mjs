/**
 * What the skill and the docs say about the plugin is true of it: every
 * `session-retro <command>` they name is one `help` lists, every
 * `session-retro docs path <name>` names a doc that exists, every settings key the
 * skill names is in the schema, and every Harness lead-in the skill reads is one
 * docs/instructions.md defines (and the other way round). The skill also names no
 * path into the plugin: the dispatcher is its one way in.
 *
 * Only a command inside backticks or at the start of a line in a fenced block is
 * checked, so prose such as "the session-retro plugin" is not mistaken for one.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { usage } from '../lib/cli.mjs';
import { listDocs } from '../lib/docs.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';

const SKILL = join(PLUGIN_ROOT, 'skills', 'retro', 'SKILL.md');
const read = (path) => readFileSync(path, 'utf8');

function markdownFiles(path) {
  if (statSync(path).isDirectory()) return readdirSync(path).flatMap((n) => markdownFiles(join(path, n)));
  return path.endsWith('.md') ? [path] : [];
}

/** The commands `help` lists: the names that start an indented line of its text. */
export function helpCommands(helpText) {
  return new Set([...helpText.matchAll(/^ {2}([a-z][a-z0-9-]*)\b/gm)].map((m) => m[1]));
}

/** Every `session-retro …` command line in a Markdown text: inside backticks, or in a fenced block. */
export function commandsIn(text) {
  const found = [];
  let fence = false;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      fence = !fence;
      continue;
    }
    const spans = fence ? [line] : [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    for (const span of spans) {
      for (const m of span.matchAll(/(?:^|[\s;|&(])session-retro ([a-z][a-z0-9-]*)((?: [^\s;|&)]+)*)/g)) {
        found.push({ command: m[1], rest: m[2].trim().split(/\s+/).filter(Boolean) });
      }
    }
  }
  return found;
}

/** The Harness lead-ins a skill reads: `Harness → **Hooks**`. */
export function leadInsRead(text) {
  return new Set([...text.matchAll(/Harness → \*\*([^*]+)\*\*/g)].map((m) => m[1]));
}

/** The lead-ins a doc defines: a bullet that starts `- **Hooks**:`. */
export function leadInsDefined(text) {
  return new Set([...text.matchAll(/^- \*\*([^*]+)\*\*:/gm)].map((m) => m[1]));
}

describe('reading the references', () => {
  test('a command is found in a code span or a fenced block, not in prose', () => {
    const text = 'The session-retro plugin runs `session-retro setup --json` and\n```\nsession-retro profile --top 5\n```\nsession-retro nothing here.';
    expect(commandsIn(text).map((c) => c.command)).toEqual(['setup', 'profile']);
  });

  test('help lists the commands and tools', () => {
    expect([...helpCommands(usage('/x', [{ name: 'profile', summary: 's' }]))].sort()).toEqual(['config', 'docs', 'help', 'profile', 'setup']);
  });

  test('lead-ins are read from a reference and defined by a bullet', () => {
    expect([...leadInsRead('see Harness → **Hooks** and Harness → **Gate runners**.')]).toEqual(['Hooks', 'Gate runners']);
    expect([...leadInsDefined('- **Hooks**: where.\n- **Commit**: how.\n- not **this**')]).toEqual(['Hooks', 'Commit']);
  });
});

describe('the skill and the docs match the plugin', () => {
  const sources = [...markdownFiles(join(PLUGIN_ROOT, 'skills')), ...markdownFiles(join(PLUGIN_ROOT, 'docs'))];
  const commands = helpCommands(usage(PLUGIN_ROOT));
  const docNames = new Set(listDocs(PLUGIN_ROOT));

  test('every `session-retro <word>` is a command or tool that help lists', () => {
    const bad = [];
    let checked = 0;
    for (const file of sources) {
      for (const { command, rest } of commandsIn(read(file))) {
        checked++;
        if (!commands.has(command)) bad.push(`${file}: session-retro ${command}`);
        if (command === 'docs' && rest[0] !== 'path') bad.push(`${file}: session-retro docs ${rest[0] ?? ''}`);
        if (command === 'config' && rest[0] !== 'show') bad.push(`${file}: session-retro config ${rest[0] ?? ''}`);
      }
    }
    expect(checked).toBeGreaterThan(10);
    expect(bad).toEqual([]);
  });

  test('every `docs path <name>` names a doc that exists', () => {
    const bad = [];
    let checked = 0;
    for (const file of sources) {
      for (const { command, rest } of commandsIn(read(file))) {
        const name = rest[1];
        if (command !== 'docs' || rest[0] !== 'path' || !name || name.startsWith('<')) continue;
        checked++;
        if (!docNames.has(name)) bad.push(`${file}: docs path ${name}`);
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });

  test('every settings key the skill names is in the schema', () => {
    const schema = JSON.parse(read(join(PLUGIN_ROOT, 'schema', 'session-retro.schema.json')));
    const named = [...read(SKILL).matchAll(/settings → `([A-Za-z]+)`/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((k) => !(k in schema.properties))).toEqual([]);
    // the skill also reads `instructions` and `runManifests` by name elsewhere
    for (const key of ['scriptDirs', 'runManifests', 'instructions']) expect(read(SKILL)).toContain(`\`${key}\``);
  });

  test('every Harness lead-in the skill reads is defined in docs/instructions.md, and each defined one is read', () => {
    const read_ = leadInsRead(read(SKILL));
    const defined = leadInsDefined(read(join(PLUGIN_ROOT, 'docs', 'instructions.md')));
    expect(read_.size).toBeGreaterThan(5);
    expect([...read_].filter((l) => !defined.has(l))).toEqual([]);
    expect([...defined].filter((l) => !read_.has(l))).toEqual([]);
  });

  test('every step section the skill says the instructions may hold is documented', () => {
    const skill = read(SKILL);
    const doc = read(join(PLUGIN_ROOT, 'docs', 'instructions.md'));
    const named = new Set([...skill.matchAll(/`## Step (\d)`/g)].map((m) => m[1]));
    expect(named.size).toBeGreaterThan(0);
    expect([...named].filter((n) => !doc.includes(`## Step ${n}`))).toEqual([]);
    // the format defines Steps 1 to 5 as a range
    expect(doc).toMatch(/## Step 1`? to `?## Step 5/);
  });

  test('the skill names no path into the plugin but the one for a shell without the command', () => {
    const fallback = '`"${CLAUDE_PLUGIN_ROOT}/cli/session-retro" <command>`';
    expect(read(SKILL).split(fallback)).toHaveLength(2);
    const skill = read(SKILL).replace(fallback, '');
    expect(skill).not.toMatch(/CLAUDE_PLUGIN_ROOT|plugins\/session-retro|tools\/profile|lib\/\w+\.mjs|bin\/session-retro|SESSION_RETRO_PLUGIN_ROOT/);
  });

  test('the skill has the frontmatter a skill needs', () => {
    const m = read(SKILL).match(/^---\nname: retro\ndescription: "([^"]+)"\n---\n/);
    expect(m).not.toBeNull();
    expect(m[1].length).toBeGreaterThan(40);
  });
});
