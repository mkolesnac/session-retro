/**
 * The pure half of `session-retro lint`: what counts as a name in a text, how each kind is
 * resolved, when a broken name is certain, and the report.
 */
import { describe, expect, test } from 'vitest';

import {
  brokenNames,
  editDistance,
  fileIndex,
  findingLine,
  frontMatter,
  importsOf,
  linksOf,
  nearest,
  normalPath,
  parseHistory,
  partsOf,
  pathWord,
  report,
  scriptCalls,
  slashNames,
  standingLoad,
  unlistedSkills,
} from './lintLib.mjs';

describe('partsOf', () => {
  test('code spans and shell fences are code; prose has its spans blanked; other fences are skipped', () => {
    const md = ['Run `scripts/a.sh` first.', '```sh', 'npm run test:routes', '```', '```json', '{"x": "lib/b.mjs"}', '```', 'Then read docs/c.md.'].join('\n');
    const { code, prose } = partsOf(md);
    expect(code).toEqual([
      { text: 'scripts/a.sh', line: 1, fence: false },
      { text: 'npm run test:routes', line: 3, fence: true },
    ]);
    expect(prose.map((p) => p.line)).toEqual([1, 8]);
    expect(prose[0].text).not.toContain('scripts/a.sh');
  });
});

describe('frontMatter', () => {
  test('reads plain, quoted and folded values', () => {
    const fm = frontMatter('---\nname: trail-map\ndescription: "Draw a trail"\nwhen_to_use: >\n  when the user asks\n  for a map\ndisable-model-invocation: true\n---\nbody');
    expect(fm).toEqual({ name: 'trail-map', description: 'Draw a trail', when_to_use: 'when the user asks for a map', 'disable-model-invocation': 'true' });
    expect(frontMatter('no front matter')).toEqual({});
  });
});

describe('pathWord', () => {
  test('a path has a folder and an extension, or ends in a slash', () => {
    expect(pathWord('scripts/check-offline.sh')).toBe('scripts/check-offline.sh');
    expect(pathWord('./tools/x.mjs,')).toBe('tools/x.mjs');
    expect(pathWord('"$CLAUDE_PROJECT_DIR"/.claude/hooks/guard.sh')).toBe('.claude/hooks/guard.sh');
    expect(pathWord('docs/')).toBe('docs/');
    expect(pathWord('origin/main')).toBeNull();
    expect(pathWord('and/or.')).toBeNull();
  });

  test('globs, placeholders, variables, URLs, packages, modules, home and absolute paths are not paths', () => {
    for (const w of ["download.saveAs('./file.pdf", 'example.org/files/a.pdf', 'Controllers/V1..V5/', 'apps/crm/…/Page.tsx', 'src/**/*.ts', 'notes/<id>.md', '$OUT/x.json', 'https://example.com/a.html', '@types/node', 'node:fs/promises', '~/.claude/x.md', '/usr/bin/env', '--out=x/y.json']) {
      expect(pathWord(w), w).toBeNull();
    }
  });

  test('a bare name counts only when asked (a link target)', () => {
    expect(pathWord('settings.md')).toBeNull();
    expect(pathWord('settings.md', { bare: true })).toBe('settings.md');
  });

  test('normalPath folds dots and refuses to climb out', () => {
    expect(normalPath('a/b/../c.md')).toBe('a/c.md');
    expect(normalPath('../x.md')).toBeNull();
  });
});

describe('the names a line gives', () => {
  test('scriptCalls finds run and test, the folder a cd or a flag names, and skips workspaces', () => {
    expect(scriptCalls('npm run test:routes')).toEqual([{ name: 'test:routes', dir: null, tool: 'npm' }]);
    expect(scriptCalls('cd app && npm test')).toEqual([{ name: 'test', dir: 'app', tool: 'npm' }]);
    expect(scriptCalls('pnpm --dir web run build')).toEqual([{ name: 'build', dir: 'web', tool: 'pnpm' }]);
    expect(scriptCalls('npm run -s lint -- --fix')).toEqual([{ name: 'lint', dir: null, tool: 'npm' }]);
    expect(scriptCalls('npm run build -w app')).toEqual([]);
    expect(scriptCalls('npm install')).toEqual([]);
    expect(scriptCalls('yarn build')).toEqual([]);
  });

  test('slashNames takes a command, never a path or a plugin skill', () => {
    expect(slashNames('run /commit, then (/land)')).toEqual(['commit', 'land']);
    expect(slashNames('see /usr/bin and /session-retro:retro')).toEqual([]);
  });

  test('importsOf takes @path with a file name, never a mention, an email or a package', () => {
    expect(importsOf('See @docs/trail-format.md and @./notes.md.')).toEqual(['docs/trail-format.md', './notes.md']);
    expect(importsOf('ask @maria, mail a@b.com, install @types/node, @~/x.md')).toEqual([]);
  });

  test('linksOf takes relative targets without their anchor', () => {
    expect(linksOf('[a](docs/a.md#top) [b](https://x.org) [c](/abs.md) [d](#here)')).toEqual(['docs/a.md']);
  });
});

describe('parseHistory', () => {
  test('keeps the newest event per path and follows a chain of renames', () => {
    const text = ['\x01c3 2026-12-18', '', 'R100\ttools/offline.mjs\ttools/checks/offline.mjs', '\x01b2 2026-12-10', '', 'R090\tscripts/check-offline.sh\ttools/offline.mjs', 'D\tscripts/old.sh', '\x01a1 2026-11-01', '', 'D\ttools/offline.mjs'].join('\n');
    const h = parseHistory(text);
    expect(h.get('scripts/check-offline.sh')).toEqual({ to: 'tools/checks/offline.mjs', commit: 'b2', date: '2026-12-10' });
    expect(h.get('tools/offline.mjs')).toEqual({ to: 'tools/checks/offline.mjs', commit: 'c3', date: '2026-12-18' });
    expect(h.get('scripts/old.sh')).toEqual({ to: null, commit: 'b2', date: '2026-12-10' });
  });
});

const HISTORY = new Map([
  ['scripts/check-offline.sh', { to: 'tools/checks/offline.mjs', commit: 'b2', date: '2026-12-10' }],
  ['scripts/old-export.sh', { to: null, commit: 'a1', date: '2026-11-01' }],
  ['out/report.md', { to: null, commit: 'a1', date: '2026-11-01' }],
  ['.claude/commands/capture-learnings.md', { to: '.claude/commands/learn.md', commit: 'c3', date: '2026-12-18' }],
]);
const FILES = ['CLAUDE.md', 'package.json', 'app/package.json', 'tools/checks/offline.mjs', 'docs/routes.md', '.claude/commands/learn.md', '.claude/hooks/no-main-edits.sh', 'packages/app/lib/trail.mjs'];
const PROJECT = {
  index: fileIndex(FILES),
  history: HISTORY,
  ignored: (p) => p === 'out/report.md',
  packages: new Map([
    ['', new Set(['test', 'test:routes', 'lint'])],
    ['app', new Set(['build'])],
  ]),
  commands: new Set(['learn', 'commit']),
  hooks: [
    { file: '.claude/settings.json', event: 'PreToolUse', command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/prod-guard.sh' },
    { file: '.claude/settings.json', event: 'PreToolUse', command: '.claude/hooks/no-main-edits.sh' },
    { file: '.claude/settings.json', event: 'Stop', command: 'node "${CLAUDE_PLUGIN_ROOT}/x.mjs"' },
  ],
  executable: () => false,
};
const lint = (content, kind = 'claude-md', path = 'CLAUDE.md') => brokenNames([{ path, kind, content }], { ...PROJECT, hooks: [] });

describe('brokenNames', () => {
  test('a path the history renamed is certain, with its new name', () => {
    expect(lint('Run `bash scripts/check-offline.sh` before a commit.')).toEqual([
      { certain: true, kind: 'path', file: 'CLAUDE.md', line: 1, name: 'scripts/check-offline.sh', reason: 'renamed to tools/checks/offline.mjs in b2 (2026-12-10)', to: 'tools/checks/offline.mjs' },
    ]);
  });

  test('a path found, found under another folder, or never in the history is no finding or unsure', () => {
    expect(lint('`tools/checks/offline.mjs` and `lib/trail.mjs`')).toEqual([]);
    expect(lint('`scripts/never-was.sh`')).toEqual([expect.objectContaining({ certain: false, reason: 'not found' })]);
  });

  test('a line about the change, or a path git ignores, is unsure', () => {
    expect(lint('`scripts/old-export.sh` was removed').map((f) => f.certain)).toEqual([false]);
    expect(lint('`scripts/check-offline.sh` is now `tools/checks/offline.mjs`').map((f) => f.certain)).toEqual([false]);
    expect(lint('Write it to `out/report.md`.').map((f) => f.certain)).toEqual([false]);
  });

  test('a package script no package.json has is certain, with the closest names', () => {
    expect(lint('```sh\nnpm run test:trails\n```')).toEqual([
      { certain: true, kind: 'package script', file: 'CLAUDE.md', line: 2, name: 'npm run test:trails', reason: 'no package.json in the project has a script "test:trails" (closest: test:routes, test)' },
    ]);
    expect(lint('`npm test` and `cd app && npm run build`')).toEqual([]);
    // a name with nothing near it in any package file: an example, or another project's
    expect(lint('`npm run special-test-command`').map((f) => f.certain)).toEqual([false]);
    expect(lint('`cd app && npm run lint`')).toEqual([expect.objectContaining({ certain: true, reason: 'app/package.json has no script "lint"' })]);
  });

  test('an import whose file does not exist is certain; one that does is fine', () => {
    expect(lint('See @docs/trail-format.md and @docs/routes.md')).toEqual([
      { certain: true, kind: 'import', file: 'CLAUDE.md', line: 1, name: '@docs/trail-format.md', reason: 'docs/trail-format.md does not exist, so Claude Code loads nothing for it' },
    ]);
    expect(lint('See @docs/trail-format.md', 'command', '.claude/commands/x.md')).toEqual([]);
  });

  test('a link resolves from its own file', () => {
    expect(lint('[routes](routes.md)', 'command', 'docs/x.md')).toEqual([]);
    expect(lint('[export](../scripts/old-export.sh)', 'command', 'docs/x.md')).toEqual([expect.objectContaining({ kind: 'link', certain: true, name: 'scripts/old-export.sh' })]);
  });

  test('a slash command the history renamed is certain; one that exists or never did is not a finding', () => {
    expect(lint('Then run /capture-learnings.')).toEqual([
      { certain: true, kind: 'slash command', file: 'CLAUDE.md', line: 1, name: '/capture-learnings', reason: 'renamed to /learn in c3 (2026-12-18)', to: '/learn' },
    ]);
    expect(lint('Then /commit, /learn and /nothing.')).toEqual([]);
    const moved = brokenNames([{ path: 'CLAUDE.md', kind: 'claude-md', content: 'Run /audit-trails.' }], { ...PROJECT, hooks: [], history: new Map([['.claude/commands/audit-trails.md', { to: '.claude/audits/trails.md', commit: 'd4', date: '2026-12-19' }]]) });
    expect(moved).toEqual([expect.objectContaining({ certain: true, reason: 'moved to .claude/audits/trails.md in d4 (2026-12-19), which is not a command' })]);
  });

  test('a hook whose script is missing or not executable is certain; a plugin path is skipped', () => {
    const out = brokenNames([], PROJECT);
    expect(out.map(findingLine)).toEqual([
      '.claude/settings.json  hook  .claude/hooks/prod-guard.sh: the PreToolUse hook runs it, and it does not exist',
      '.claude/settings.json  hook  .claude/hooks/no-main-edits.sh: the PreToolUse hook runs it, and it is not executable',
    ]);
  });
});

describe('nearest', () => {
  test('close by edits or by the first part', () => {
    expect(editDistance('kitten', 'sitting')).toBe(3);
    expect(nearest('test:trails', ['test:routes', 'test', 'lint', 'build'])).toEqual(['test:routes', 'test']);
  });
});

describe('unlistedSkills', () => {
  const skills = [
    { name: 'trail-map', path: '.claude/skills/trail-map/SKILL.md', addedAt: 100, modelInvocable: true },
    { name: 'weather', path: '.claude/skills/weather/SKILL.md', addedAt: 100, modelInvocable: true },
    { name: 'release', path: '.claude/skills/release/SKILL.md', addedAt: 100, modelInvocable: false },
    { name: 'fresh', path: '.claude/skills/fresh/SKILL.md', addedAt: 500, modelInvocable: true },
  ];
  test('a skill the model may start that no recent listing had, added before them all', () => {
    const listings = [
      { session: 's2', startedAt: 400, names: new Set(['weather', 'other:plugin-skill']) },
      { session: 's1', startedAt: 300, names: new Set(['weather']) },
    ];
    expect(unlistedSkills(skills, listings)).toEqual([{ name: 'trail-map', path: '.claude/skills/trail-map/SKILL.md', sessions: 2 }]);
    expect(unlistedSkills(skills, [])).toEqual([]);
  });
});

describe('standingLoad and the report', () => {
  const load = standingLoad({
    files: [{ path: 'CLAUDE.md', kind: 'start', chars: 4000, imports: [{ path: 'docs/routes.md', chars: 2000 }] }],
    skills: [{ name: 'trail-map', chars: 300 }, { name: 'weather', chars: 120 }],
    agents: [],
    ledger: [{ instructions: [{ path: 'CLAUDE.md' }] }, { instructions: [] }],
  });

  test('sizes each file with its imports and counts the sessions that loaded it', () => {
    expect(load.files[0]).toMatchObject({ path: 'CLAUDE.md', total: 6000, sessions: 1 });
    expect(load.skills).toMatchObject({ count: 2, chars: 420 });
    expect(load.sessions).toBe(2);
  });

  test('the report lists certain names, hides unsure ones unless asked, and says the sizes are not findings', () => {
    const broken = lint('`bash scripts/check-offline.sh` and `scripts/never-was.sh`');
    const text = report({ broken, unlisted: [], load, git: true });
    expect(text).toContain('1 broken name(s)');
    expect(text).toContain('CLAUDE.md:1  path  scripts/check-offline.sh: renamed to tools/checks/offline.mjs');
    expect(text).not.toContain('never-was');
    expect(text).toContain('6.0k  every session    1 sessions  CLAUDE.md (+1 import(s): 4.0k own)');
    expect(text).toContain('These are sizes, not findings');
    expect(report({ broken, unlisted: [], load, git: false }, { unsure: true })).toContain('scripts/never-was.sh: not found');
  });
});
