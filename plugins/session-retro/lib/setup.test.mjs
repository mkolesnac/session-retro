import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { BIN, cleanup, git, makeRepo, tempDir } from '../tests/helpers.mjs';
import { projectSlug } from './projectRoot.mjs';
import {
  applyAnswers,
  bashCallsIn,
  candidateDirOf,
  confidentScriptDirs,
  detect,
  findInstructionsUnderDocs,
  findJsonFiles,
  groupManifestPaths,
  isRetroInstructions,
  isRunManifest,
  mergeExisting,
  loneManifestCandidates,
  parseSetupArgs,
  scriptDirCandidates,
  scriptDirEvidence,
  settingsFileText,
} from './setup.mjs';

afterAll(cleanup);

// ── The pure half ────────────────────────────────────────────────────────────

describe('confidentScriptDirs', () => {
  test('the conventional top-level folders that hold a tracked script file, sorted', () => {
    const files = ['tools/lint.mjs', 'dev/x/pack.sh', 'bin/notes', 'scripts/README.md', 'hack/run.py', 'src/app.ts', 'apps/site/scripts/a.mjs'];
    expect(confidentScriptDirs(files)).toEqual(['dev', 'hack', 'tools']);
  });

  test('a script file at the root, or none at all, gives none', () => {
    expect(confidentScriptDirs(['build.mjs', 'README.md'])).toEqual([]);
    expect(confidentScriptDirs([])).toEqual([]);
  });
});

describe('candidateDirOf', () => {
  test('a conventional top-level folder is itself', () => {
    expect(candidateDirOf('scripts/export/notes.mjs')).toBe('scripts');
  });

  test('the shallowest nested conventional folder, else the top-level folder', () => {
    expect(candidateDirOf('apps/site/scripts/export.mjs')).toBe('apps/site/scripts');
    expect(candidateDirOf('apps/tools/scripts/export.mjs')).toBe('apps/tools');
    expect(candidateDirOf('ops/deploy.sh')).toBe('ops');
    expect(candidateDirOf('ops/deep/er/deploy.sh')).toBe('ops');
  });

  test('a file at the root, or under node_modules, has none', () => {
    expect(candidateDirOf('build.mjs')).toBeNull();
    expect(candidateDirOf('node_modules/x/run.js')).toBeNull();
  });
});

describe('script folder evidence', () => {
  const tracked = new Set(['apps/site/scripts/export.mjs', 'apps/site/src/list.test.ts', 'ops/deploy.sh', 'scripts/build.mjs', 'ops/fixtures/seed.mjs']);
  const roots = ['/work/trail'];
  const call = (session, command, cwd = '/work/trail') => ({ session, command, cwd });

  test('counts the sessions that ran a tracked script from each folder', () => {
    const evidence = scriptDirEvidence(
      [
        call('s1', 'cd apps/site && node scripts/export.mjs'),
        call('s2', 'node scripts/export.mjs', '/work/trail/apps/site'),
        call('s2', 'node apps/site/scripts/export.mjs'),
        call('s3', 'bash ops/deploy.sh'),
        call('s3', 'node scripts/build.mjs'),
      ],
      { tracked, roots },
    );
    expect([...evidence.get('apps/site/scripts')].sort()).toEqual(['s1', 's2']);
    expect([...evidence.get('ops')]).toEqual(['s3']);
    expect([...evidence.get('scripts')]).toEqual(['s3']);
  });

  test('an untracked script, a test and a fixture are not tools', () => {
    const evidence = scriptDirEvidence(
      [call('s1', 'node scripts/throwaway.mjs'), call('s1', 'node apps/site/src/list.test.ts'), call('s1', 'node ops/fixtures/seed.mjs')],
      { tracked, roots },
    );
    expect(evidence.size).toBe(0);
  });

  test('a folder is offered at three sessions, never when detection has it, most used first', () => {
    const evidence = new Map([
      ['ops', new Set(['a', 'b', 'c', 'd'])],
      ['apps/site/scripts', new Set(['a', 'b', 'c'])],
      ['cron', new Set(['a', 'b'])],
      ['scripts', new Set(['a', 'b', 'c', 'd', 'e'])],
    ]);
    expect(scriptDirCandidates(evidence, { exclude: ['scripts'] })).toEqual([
      { dir: 'ops', sessions: 4 },
      { dir: 'apps/site/scripts', sessions: 3 },
    ]);
  });
});

describe('bashCallsIn', () => {
  const line = (o) => JSON.stringify(o);
  const bash = (command, cwd = '/work/trail') => line({ type: 'assistant', cwd, message: { content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } });

  test('the command and the working folder of each Bash call, and nothing else', () => {
    const text = [
      line({ type: 'user', message: { content: 'hello' } }),
      bash('node scripts/a.mjs'),
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u', name: 'Read', input: { file_path: '/x' } }] } }),
      line({ type: 'api-request-shape', shape: { tools: [{ name: 'Bash', description: 'runs a command' }] } }),
      bash('ls', '/work/trail/app'),
      '{ not json "name":"Bash","input":{',
    ].join('\n');
    expect(bashCallsIn(text)).toEqual([
      { command: 'node scripts/a.mjs', cwd: '/work/trail' },
      { command: 'ls', cwd: '/work/trail/app' },
    ]);
    expect(bashCallsIn(Buffer.from(text))).toHaveLength(2);
    expect(bashCallsIn('')).toEqual([]);
  });
});

describe('run manifests', () => {
  const known = new Set(['s1', 's2']);

  test('a manifest is a JSON file whose top-level sessions array holds a session of the project', () => {
    expect(isRunManifest('{"sessions":["s1"]}', known)).toBe(true);
    expect(isRunManifest('{"sessions":["x","s2"],"other":1}', known)).toBe(true);
    expect(isRunManifest('{"sessions":["x"]}', known)).toBe(false);
    expect(isRunManifest('{"sessions":"s1"}', known)).toBe(false);
    expect(isRunManifest('{"nested":{"sessions":["s1"]}}', known)).toBe(false);
    expect(isRunManifest('{"sessions": [1, 2]}', known)).toBe(false);
    expect(isRunManifest('["s1"]', known)).toBe(false);
    expect(isRunManifest('{ not json "sessions"', known)).toBe(false);
  });

  test('files that differ in one folder segment are one glob', () => {
    expect(groupManifestPaths(['runs/b/run.json', 'runs/a/run.json', 'runs/c/run.json'])).toEqual([
      { glob: 'runs/*/run.json', paths: ['runs/a/run.json', 'runs/b/run.json', 'runs/c/run.json'] },
    ]);
    expect(groupManifestPaths(['.hidden/runs/2026/x/run.json', '.hidden/runs/2027/x/run.json'])[0].glob).toBe('.hidden/runs/*/x/run.json');
  });

  test('a different depth or file name is another group, and a lone file is its own path', () => {
    const groups = groupManifestPaths(['runs/a/run.json', 'runs/b/run.json', 'runs/c/other.json', 'runs/d/e/run.json', 'top.json']);
    expect(groups.map((g) => g.glob)).toEqual(['runs/*/run.json', 'runs/c/other.json', 'runs/d/e/run.json', 'top.json']);
  });

  test('where several segments differ the files are split by the first of them', () => {
    const groups = groupManifestPaths(['a/1/run.json', 'a/2/run.json', 'b/1/run.json', 'b/2/run.json', 'c/1/run.json']);
    expect(groups.map((g) => [g.glob, g.paths.length])).toEqual([['a/*/run.json', 2], ['b/*/run.json', 2], ['c/1/run.json', 1]]);
  });

  test('every glob matches its own files', async () => {
    const { matchGlob } = await import('./glob.mjs');
    const paths = ['runs/a/run.json', 'runs/b/run.json', 'batches/x/y/manifest.json', 'batches/z/y/manifest.json', '.claude/runs/1/run.json', '.claude/runs/2/run.json'];
    for (const g of groupManifestPaths(paths)) for (const p of g.paths) expect(matchGlob(g.glob, p), `${g.glob} ~ ${p}`).toBe(true);
  });

  test('a lone manifest is offered as a glob over its run folder first, then as itself', () => {
    expect(loneManifestCandidates('runs/2027-01/run.json')).toEqual(['runs/*/run.json', 'runs/2027-01/run.json']);
    expect(loneManifestCandidates('runs/run.json')).toEqual(['runs/run.json']);
    expect(loneManifestCandidates('run.json')).toEqual(['run.json']);
  });
});

describe('findJsonFiles', () => {
  /** A fake tree: folder → entries. */
  const tree = {
    '': ['a.json', 'notes.md', '.claude/', 'node_modules/', '.git/', 'runs/', 'deep/', 'wt/'],
    '.claude': ['worktrees/', 'ci/'],
    '.claude/worktrees': ['x/'],
    '.claude/worktrees/x': ['run.json'],
    '.claude/ci': ['cfg.json'],
    node_modules: ['pkg.json'],
    '.git': ['config.json'],
    runs: ['r1/', 'r2/'],
    'runs/r1': ['run.json'],
    'runs/r2': ['run.json'],
    deep: ['a/'],
    'deep/a': ['b/'],
    'deep/a/b': ['c.json', 'c/'],
    'deep/a/b/c': ['too-deep.json'],
    wt: ['run.json'],
  };
  const readdir = (dir) => {
    const rel = dir.replace(/^\/root\/?/, '');
    return (tree[rel] ?? []).map((n) => ({ name: n.replace(/\/$/, ''), isDirectory: n.endsWith('/'), isFile: !n.endsWith('/') }));
  };

  test('json files up to four segments deep, never node_modules, .git, worktree folders', () => {
    expect(findJsonFiles('/root', { readdir, excludeDirs: ['wt'] })).toEqual(['.claude/ci/cfg.json', 'a.json', 'deep/a/b/c.json', 'runs/r1/run.json', 'runs/r2/run.json']);
  });

  test('a tracked-in-tree worktree folder is skipped only when named', () => {
    expect(findJsonFiles('/root', { readdir })).toContain('wt/run.json');
  });
});

describe('retro instructions', () => {
  test('the first heading decides', () => {
    expect(isRetroInstructions('# Retro instructions\n\n## Harness\n')).toBe(true);
    expect(isRetroInstructions('\n\n# Retro instructions  \nbody')).toBe(true);
    expect(isRetroInstructions('---\ntitle: x\n---\n\n# Retro instructions\n')).toBe(true);
    expect(isRetroInstructions('# Notes\n\n# Retro instructions\n')).toBe(false);
    expect(isRetroInstructions('## Retro instructions\n')).toBe(false);
    expect(isRetroInstructions('')).toBe(false);
  });

  test('finds them under docs/, at most three folders deep', () => {
    const files = {
      'docs/retro.md': '# Retro instructions\n',
      'docs/guide/other.md': '# Guide\n',
      'docs/a/b/c/deep.md': '# Retro instructions\n',
      'docs/a/mine.md': '# Retro instructions\n',
      'docs/a/b/d.md': '# Retro instructions\n',
    };
    const tree = { docs: ['retro.md', 'guide/', 'a/'], 'docs/guide': ['other.md'], 'docs/a': ['mine.md', 'b/'], 'docs/a/b': ['d.md', 'c/'], 'docs/a/b/c': ['deep.md'] };
    const readdir = (dir) => (tree[dir.replace(/^\/root\//, '')] ?? []).map((n) => ({ name: n.replace(/\/$/, ''), isDirectory: n.endsWith('/'), isFile: !n.endsWith('/') }));
    const read = (p) => files[p.replace(/^\/root\//, '')];
    expect(findInstructionsUnderDocs('/root', { readdir, read })).toEqual(['docs/a/b/d.md', 'docs/a/mine.md', 'docs/retro.md']);
  });
});

describe('detect and applyAnswers', () => {
  const trackedFiles = ['scripts/build.mjs', 'tools/lint.mjs', 'src/app.ts'];

  test('nothing special: the default script folders and the other defaults, so the file holds only the version', () => {
    const d = detect({ trackedFiles });
    expect(d.settings).toEqual({});
    expect(d.effective).toEqual({ scriptDirs: ['scripts', 'tools'], runManifests: [], instructions: '.claude/session-retro.md' });
    expect(d.unsure).toEqual([]);
  });

  test('a script folder the default does not name is written; a default list is left out', () => {
    expect(detect({ trackedFiles: ['dev/pack.sh', 'tools/lint.mjs'] }).settings).toEqual({ scriptDirs: ['dev', 'tools'] });
    expect(detect({ trackedFiles: ['notes/readme.md'] }).settings).toEqual({});
    expect(detect({ trackedFiles: ['scripts/README.md', 'tools/x.mjs'] }).settings).toEqual({ scriptDirs: ['tools'] });
  });

  test('several manifests make a glob and are sure; one is unsure and is left out', () => {
    const d = detect({ trackedFiles, manifests: ['runs/a/run.json', 'runs/b/run.json', 'batches/x/manifest.json'] });
    expect(d.settings).toEqual({ runManifests: ['runs/*/run.json'] });
    expect(d.unsure).toEqual([
      { key: 'runManifests', candidates: ['batches/*/manifest.json', 'batches/x/manifest.json'], why: expect.stringContaining('batches/x/manifest.json') },
    ]);
  });

  test('script folders found only in the calls are unsure, with their sessions in the reason', () => {
    const evidence = new Map([['ops', new Set(['a', 'b', 'c'])]]);
    const d = detect({ trackedFiles, evidence });
    expect(d.settings).toEqual({});
    expect(d.unsure).toEqual([{ key: 'scriptDirs', candidates: ['ops'], why: expect.stringContaining('ops (3 sessions)') }]);
  });

  test('instructions: the default file wins, one under docs/ is used, several are asked about', () => {
    expect(detect({ trackedFiles, instructions: { atDefault: true, underDocs: ['docs/retro.md'] } }).settings).toEqual({});
    expect(detect({ trackedFiles, instructions: { atDefault: false, underDocs: ['docs/retro.md'] } }).settings).toEqual({ instructions: 'docs/retro.md' });
    const many = detect({ trackedFiles, instructions: { atDefault: false, underDocs: ['docs/a.md', 'docs/b.md'] } });
    expect(many.settings).toEqual({});
    expect(many.unsure).toEqual([{ key: 'instructions', candidates: ['docs/a.md', 'docs/b.md'], why: expect.stringContaining('docs/') }]);
  });

  test('answers add script folders and manifests and settle the question they answer; instructions replace', () => {
    const d = detect({
      trackedFiles: [...trackedFiles, 'ops/deploy.sh'],
      evidence: new Map([['ops', new Set(['a', 'b', 'c'])]]),
      manifests: ['batches/x/manifest.json'],
      instructions: { atDefault: false, underDocs: ['docs/a.md', 'docs/b.md'] },
    });
    expect(d.unsure.map((u) => u.key)).toEqual(['scriptDirs', 'runManifests', 'instructions']);
    const answered = applyAnswers(d, { scriptDirs: ['ops'], runManifests: ['batches/*/manifest.json'], instructions: 'docs/b.md' });
    expect(answered.unsure).toEqual([]);
    expect(answered.settings).toEqual({ instructions: 'docs/b.md', runManifests: ['batches/*/manifest.json'], scriptDirs: ['ops', 'scripts', 'tools'] });
    // an answer that is not one of the candidates leaves the question open
    expect(applyAnswers(d, { scriptDirs: ['elsewhere'] }).unsure.map((u) => u.key)).toEqual(['scriptDirs', 'runManifests', 'instructions']);
  });

  test('the file text has sorted keys and ends with a newline', () => {
    const text = settingsFileText({ scriptDirs: ['dev'], instructions: 'docs/retro.md', runManifests: ['r/*/run.json'] });
    expect(Object.keys(JSON.parse(text))).toEqual(['instructions', 'runManifests', 'scriptDirs', 'version']);
    expect(text.endsWith('}\n')).toBe(true);
    expect(JSON.parse(settingsFileText({}))).toEqual({ version: 1 });
  });
});

describe('mergeExisting and removals', () => {
  const trackedFiles = ['scripts/build.mjs', 'ops/deploy.sh', 'tools/lint.mjs'];
  const env = { isTrackedDir: (d) => ['scripts', 'ops', 'tools'].includes(d), globMatches: (g) => g.startsWith('runs/') };

  test('the existing values are the start; detection adds; instructions in the file win', () => {
    const detection = detect({ trackedFiles, manifests: ['batches/a/m.json', 'batches/b/m.json'], instructions: { atDefault: false, underDocs: ['docs/a.md', 'docs/b.md'] } });
    const merged = mergeExisting(detection, { version: 1, scriptDirs: ['ops'], runManifests: ['runs/*/run.json'], instructions: 'docs/mine.md' }, env);
    expect(merged.effective).toEqual({ scriptDirs: ['ops', 'scripts', 'tools'], runManifests: ['batches/*/m.json', 'runs/*/run.json'], instructions: 'docs/mine.md' });
    expect(merged.unsure).toEqual([]);
    expect(merged.dropped).toEqual([]);
    expect(merged.existing).toBe('valid');
  });

  test('a folder that is no longer tracked and a glob that matches nothing are dropped, with the reason', () => {
    const merged = mergeExisting(detect({ trackedFiles }), { version: 1, scriptDirs: ['gone', 'ops'], runManifests: ['old/*/run.json'] }, env);
    expect(merged.effective.scriptDirs).toEqual(['ops', 'scripts', 'tools']);
    expect(merged.effective.runManifests).toEqual([]);
    expect(merged.dropped).toEqual([
      { key: 'scriptDirs', value: 'gone', why: expect.stringContaining('no longer a tracked folder') },
      { key: 'runManifests', value: 'old/*/run.json', why: expect.stringContaining('no longer matches') },
    ]);
  });

  test('an unsure candidate the file already holds, or a glob of the file already covers, is not asked again', () => {
    const detection = detect({ trackedFiles, evidence: new Map([['ops', new Set(['a', 'b', 'c'])]]), manifests: ['runs/x/run.json'] });
    expect(detection.unsure.map((u) => u.key)).toEqual(['scriptDirs', 'runManifests']);
    expect(mergeExisting(detection, { version: 1, scriptDirs: ['ops'], runManifests: ['runs/*/run.json'] }, env).unsure).toEqual([]);
  });

  test('without a file, the detection is unchanged', () => {
    const detection = detect({ trackedFiles });
    expect(mergeExisting(detection, null, env)).toBe(detection);
  });

  test('a remove flag takes out a value, whether detected, kept from the file or added', () => {
    const merged = mergeExisting(detect({ trackedFiles }), { version: 1, scriptDirs: ['ops'], runManifests: ['runs/*/run.json'] }, env);
    const out = applyAnswers(merged, { removeScriptDirs: ['ops', 'tools'], removeRunManifests: ['runs/*/run.json'] });
    expect(out.effective).toEqual({ scriptDirs: ['scripts'], runManifests: [], instructions: '.claude/session-retro.md' });
    expect(out.settings).toEqual({ scriptDirs: ['scripts'] });
    expect(out.dropped).toEqual([]);
  });
});

describe('parseSetupArgs', () => {
  test('flags, repeated answers, cleaned paths', () => {
    expect(parseSetupArgs(['--print', '--json', '--instructions', './docs/retro.md', '--script-dir', 'apps/site/scripts/', '--script-dir', 'ops', '--run-manifest', 'runs/*/run.json'])).toEqual({
      print: true,
      json: true,
      help: false,
      instructions: 'docs/retro.md',
      scriptDirs: ['apps/site/scripts', 'ops'],
      runManifests: ['runs/*/run.json'],
      removeScriptDirs: [],
      removeRunManifests: [],
    });
    expect(parseSetupArgs(['--remove-script-dir', 'ops/', '--remove-run-manifest', 'runs/*/run.json'])).toMatchObject({ removeScriptDirs: ['ops'], removeRunManifests: ['runs/*/run.json'] });
    expect(parseSetupArgs(['-h']).help).toBe(true);
  });

  test('an unknown flag or a flag without its value is a usage error', () => {
    expect(() => parseSetupArgs(['--bogus'])).toThrow(/unknown argument "--bogus"/);
    expect(() => parseSetupArgs(['--script-dir'])).toThrow(/needs a value/);
    expect(() => parseSetupArgs(['--script-dir', '--print'])).toThrow(/needs a value/);
  });
});

// ── The command, on a project ────────────────────────────────────────────────

const SESSIONS = ['aaaaaaaa-1111-4111-8111-000000000001', 'bbbbbbbb-2222-4222-8222-000000000002', 'cccccccc-3333-4333-8333-000000000003'];

/** A repository with the files, and a transcripts folder with a session per id, each with Bash calls. */
function project({ files, calls = {} }) {
  const repo = makeRepo();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'files'], repo);
  const projects = tempDir('sr-projects-');
  const dir = join(projects, projectSlug(repo));
  mkdirSync(dir);
  for (const id of SESSIONS) {
    const lines = (calls[id] ?? []).map((command) =>
      JSON.stringify({ type: 'assistant', cwd: repo, message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } }),
    );
    writeFileSync(join(dir, `${id}.jsonl`), lines.join('\n'));
  }
  return { repo, projects, dir };
}

const run = ({ repo, projects }, ...args) =>
  spawnSync(BIN, ['setup', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, SESSION_RETRO_PROJECTS_DIR: projects } });

const manifest = (...ids) => `${JSON.stringify({ sessions: ids })}\n`;

describe('session-retro setup', () => {
  const base = {
    'apps/site/scripts/export.mjs': 'x\n',
    'ops/deploy.sh': 'x\n',
    'scripts/build.mjs': 'x\n',
    'runs/2027-01/run.json': manifest(SESSIONS[0]),
  };
  const every = (command) => Object.fromEntries(SESSIONS.map((id) => [id, [command]]));

  test('asks about a nested script folder run in three sessions and about a lone manifest, and writes nothing under --print or --json', () => {
    const p = project({ files: base, calls: every('cd apps/site && node scripts/export.mjs') });
    for (const flags of [['--print', '--json'], ['--json'], ['--print']]) {
      const r = run(p, ...flags);
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(join(p.repo, 'session-retro.json'))).toBe(false);
      if (!flags.includes('--json')) {
        expect(r.stdout).toContain('nothing written');
        expect(r.stdout).toContain('scriptDirs: apps/site/scripts');
        continue;
      }
      const out = JSON.parse(r.stdout);
      expect(out.settings).toEqual({ version: 1 });
      expect(out.effective.scriptDirs).toEqual(['scripts']);
      expect(out.unsure).toEqual([
        { key: 'scriptDirs', candidates: ['apps/site/scripts'], why: expect.stringContaining('apps/site/scripts (3 sessions)') },
        { key: 'runManifests', candidates: ['runs/*/run.json', 'runs/2027-01/run.json'], why: expect.any(String) },
      ]);
    }
  });

  test('a folder run in only two sessions, or only mentioned, is not offered', () => {
    const calls = { [SESSIONS[0]]: ['node ops/deploy.sh'], [SESSIONS[1]]: ['bash ops/deploy.sh'], [SESSIONS[2]]: ['cat ops/deploy.sh'] };
    const out = JSON.parse(run(project({ files: base, calls }), '--json').stdout);
    expect(out.unsure.map((u) => u.key)).toEqual(['runManifests']);
  });

  test('subagent transcripts count toward their session', () => {
    const p = project({ files: base, calls: { [SESSIONS[0]]: ['bash ops/deploy.sh'] } });
    const call = (command) => JSON.stringify({ type: 'assistant', cwd: p.repo, message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } });
    for (const id of SESSIONS.slice(1)) {
      const sub = join(p.dir, id, 'subagents');
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, 'agent-1.jsonl'), call('bash ops/deploy.sh'));
    }
    expect(JSON.parse(run(p, '--json').stdout).unsure[0]).toMatchObject({ key: 'scriptDirs', candidates: ['ops'] });
  });

  test('the answers are flags: the file gets the folder and the glob, and no question is left', () => {
    const p = project({ files: base, calls: every('cd apps/site && node scripts/export.mjs') });
    const r = run(p, '--script-dir', 'apps/site/scripts', '--run-manifest', 'runs/*/run.json');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`wrote ${join(p.repo, 'session-retro.json')}`);
    expect(r.stdout).not.toContain('unsure');
    const text = readFileSync(join(p.repo, 'session-retro.json'), 'utf8');
    expect(JSON.parse(text)).toEqual({ runManifests: ['runs/*/run.json'], scriptDirs: ['apps/site/scripts', 'scripts'], version: 1 });
    expect(text.endsWith('\n')).toBe(true);
    // the same run again replaces the file, whatever it held
    writeFileSync(join(p.repo, 'session-retro.json'), '{ broken');
    const again = run(p, '--script-dir', 'apps/site/scripts');
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('replaced the invalid file that was there');
    expect(JSON.parse(readFileSync(join(p.repo, 'session-retro.json'), 'utf8')).scriptDirs).toEqual(['apps/site/scripts', 'scripts']);
  });

  test('with no flag the unsure items stay out of the file and are printed', () => {
    const p = project({ files: base, calls: every('cd apps/site && node scripts/export.mjs') });
    const r = run(p);
    expect(r.status).toBe(0);
    expect(JSON.parse(readFileSync(join(p.repo, 'session-retro.json'), 'utf8'))).toEqual({ version: 1 });
    expect(r.stdout).toContain('unsure (left out');
  });

  test('a manifest that is untracked and ignored is found, and one for no session of the project is not', () => {
    const p = project({
      files: { 'scripts/build.mjs': 'x\n', '.gitignore': 'private-runs/\n' },
    });
    for (const [i, id] of SESSIONS.entries()) {
      mkdirSync(join(p.repo, 'private-runs', `r${i}`), { recursive: true });
      writeFileSync(join(p.repo, 'private-runs', `r${i}`, 'run.json'), manifest(id));
    }
    mkdirSync(join(p.repo, 'private-runs', 'stranger'));
    writeFileSync(join(p.repo, 'private-runs', 'stranger', 'run.json'), manifest('99999999-0000-4000-8000-000000000000'));
    expect(git(['status', '--porcelain', '--ignored'], p.repo)).toContain('private-runs');
    const out = JSON.parse(run(p, '--json').stdout);
    expect(out.settings).toEqual({ version: 1, runManifests: ['private-runs/*/run.json'] });
    expect(out.unsure).toEqual([]);
  });

  test('an instructions file under docs/ is the setting; two are a question; .claude/session-retro.md ends the search', () => {
    const one = project({ files: { 'scripts/a.mjs': 'x\n', 'docs/retro.md': '# Retro instructions\n' } });
    expect(JSON.parse(run(one, '--json').stdout).settings.instructions).toBe('docs/retro.md');
    const two = project({ files: { 'scripts/a.mjs': 'x\n', 'docs/a.md': '# Retro instructions\n', 'docs/b.md': '# Retro instructions\n' } });
    expect(JSON.parse(run(two, '--json').stdout).unsure).toEqual([{ key: 'instructions', candidates: ['docs/a.md', 'docs/b.md'], why: expect.any(String) }]);
    expect(JSON.parse(run(two, '--json', '--instructions', 'docs/b.md').stdout)).toMatchObject({ settings: { instructions: 'docs/b.md' }, unsure: [] });
    const claude = project({ files: { 'scripts/a.mjs': 'x\n', '.claude/session-retro.md': '# Retro instructions\n', 'docs/a.md': '# Retro instructions\n' } });
    expect(JSON.parse(run(claude, '--json').stdout)).toMatchObject({ settings: { version: 1 }, unsure: [] });
  });

  test('an answer outside the project, or a script folder that is not tracked, exits 1 and writes nothing', () => {
    const p = project({ files: base });
    for (const flags of [['--script-dir', '../elsewhere'], ['--script-dir', 'missing'], ['--instructions', '/abs/retro.md'], ['--run-manifest', '../*/run.json']]) {
      const r = run(p, ...flags);
      expect(r.status, flags.join(' ')).toBe(1);
      expect(r.stderr).toContain('an answer is not valid');
    }
    expect(existsSync(join(p.repo, 'session-retro.json'))).toBe(false);
  });

  test('--help prints the usage and an unknown flag exits 2', () => {
    const p = project({ files: base });
    const help = run(p, '--help');
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--run-manifest <glob>');
    expect(run(p, '--bogus').status).toBe(2);
  });

  test('a re-run keeps what the file holds, reports what vanished, and removes only on request', () => {
    const p = project({ files: { ...base, 'cron/run.sh': 'x\n' }, calls: every('cd apps/site && node scripts/export.mjs') });
    const file = join(p.repo, 'session-retro.json');
    const read = () => JSON.parse(readFileSync(file, 'utf8'));
    // the owner's earlier choices, two of which have since gone
    writeFileSync(file, JSON.stringify({ version: 1, scriptDirs: ['cron', 'retired'], runManifests: ['runs/*/run.json', 'old/*/run.json'], instructions: 'docs/mine.md' }));
    const preview = JSON.parse(run(p, '--json').stdout);
    expect(preview.existing).toBe('valid');
    expect(preview.settings).toEqual({ instructions: 'docs/mine.md', runManifests: ['runs/*/run.json'], scriptDirs: ['cron', 'scripts'], version: 1 });
    expect(preview.dropped).toEqual([
      { key: 'scriptDirs', value: 'retired', why: expect.any(String) },
      { key: 'runManifests', value: 'old/*/run.json', why: expect.any(String) },
    ]);
    expect(preview.unsure.map((u) => u.key)).toEqual(['scriptDirs']);
    expect(read().scriptDirs).toEqual(['cron', 'retired']); // --json wrote nothing

    const r = run(p, '--script-dir', 'apps/site/scripts');
    expect(r.stdout).toContain('updated the file that was there');
    expect(r.stdout).toContain('dropped from the file that was there');
    expect(r.stdout).toContain('scriptDirs: retired');
    expect(read()).toEqual({ instructions: 'docs/mine.md', runManifests: ['runs/*/run.json'], scriptDirs: ['apps/site/scripts', 'cron', 'scripts'], version: 1 });

    // a run with no flag keeps the folder added before
    expect(run(p).status).toBe(0);
    expect(read().scriptDirs).toEqual(['apps/site/scripts', 'cron', 'scripts']);

    const removed = run(p, '--remove-script-dir', 'cron', '--remove-script-dir', 'apps/site/scripts', '--remove-run-manifest', 'runs/*/run.json');
    expect(removed.status, removed.stderr).toBe(0);
    expect(read()).toEqual({ instructions: 'docs/mine.md', version: 1 }); // scripts is the default, so it is left out
    expect(run(p, '--instructions', 'docs/other.md').status).toBe(0);
    expect(read().instructions).toBe('docs/other.md');
  });

  test('an invalid file is replaced and the output says why', () => {
    const p = project({ files: base });
    writeFileSync(join(p.repo, 'session-retro.json'), JSON.stringify({ version: 1, scriptDirs: 'scripts' }));
    const preview = JSON.parse(run(p, '--json').stdout);
    expect(preview.existing).toBe('invalid');
    expect(preview.existingProblems[0]).toMatch(/^scriptDirs: expected array/);
    const r = run(p);
    expect(r.stdout).toContain('replaced the invalid file that was there');
    expect(r.stdout).toContain('is not valid and is replaced');
    expect(JSON.parse(readFileSync(join(p.repo, 'session-retro.json'), 'utf8'))).toEqual({ version: 1 });
  });

  test('a value named by both an add and a remove flag is refused', () => {
    const p = project({ files: base });
    const r = run(p, '--script-dir', 'ops', '--remove-script-dir', 'ops');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('named by both');
  });

  test('a project outside git still works, on whatever its folder holds', () => {
    const dir = tempDir('sr-nogit-');
    const projects = tempDir('sr-projects-');
    const r = spawnSync(BIN, ['setup', '--json'], { cwd: dir, encoding: 'utf8', env: { ...process.env, SESSION_RETRO_PROJECTS_DIR: projects } });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ settings: { version: 1 }, unsure: [] });
  });
});
