import { describe, expect, it, test } from 'vitest';

import {
  addSkillUse,
  calledName,
  errorNamesCall,
  commandRuns,
  failedNameHistory,
  idleSkills,
  isMissingName,
  skillHome,
  buildIdf,
  CACHE_FORMAT,
  committedRunsOf,
  committedScriptOf,
  containment,
  externalTargetsOf,
  extractScripts,
  historyCacheKey,
  matchScriptHistory,
  MIN_BODY_CHARS,
  pathToken,
  pathTokens,
  programsIn,
  projectRelative,
  repeatedExternalInputs,
  scriptFingerprint,
  scriptRunsIn,
  scriptTimeTable,
  scriptTokens,
  similarity,
} from './scriptHistoryLib.mjs';

const pad = (s) => `${s}\n${'// filler\n'.repeat(Math.ceil(MIN_BODY_CHARS / 10))}`;

const SHOT = pad(`async page => {
  const B = 'http://localhost:4100';
  const go = async (p) => page.goto(B + p, { waitUntil: 'networkidle' });
  for (const [w, h] of [[1366, 768], [1920, 1080]]) {
    await page.setViewportSize({ width: w, height: h });
    await go('/');
    await page.waitForTimeout(400);
    await page.screenshot({ path: '/tmp/x.png', fullPage: true });
  }
}`);

describe('extractScripts', () => {
  it('takes a code file written to a temporary place, not one in the repo or a short one', () => {
    expect(extractScripts({ name: 'Write', input: { file_path: '/private/tmp/claude-501/x/scratchpad/shots.js', content: SHOT } })).toEqual([
      { name: 'shots.js', kind: 'file', body: SHOT },
    ]);
    expect(extractScripts({ name: 'Write', input: { file_path: '/home/ann/notes/scripts/shots.js', content: SHOT } })).toEqual([]);
    expect(extractScripts({ name: 'Write', input: { file_path: '/tmp/notes.md', content: SHOT } })).toEqual([]);
    expect(extractScripts({ name: 'Write', input: { file_path: '/tmp/a.js', content: 'x()' } })).toEqual([]);
  });

  it('takes a heredoc written to a temporary file or fed to an interpreter', () => {
    const toFile = extractScripts({ name: 'Bash', input: { command: `cat > "$TMPDIR/scan.mjs" <<'EOF'\n${SHOT}\nEOF\nnode "$TMPDIR/scan.mjs"` } });
    expect(toFile).toEqual([{ name: 'scan.mjs', kind: 'file', body: SHOT }]);
    const inline = extractScripts({ name: 'Bash', input: { command: `cd /repo && python3 - <<'EOF'\n${SHOT}\nEOF` } });
    expect(inline.map((s) => [s.name, s.kind])).toEqual([['python3 heredoc', 'inline']]);
    expect(extractScripts({ name: 'Bash', input: { command: `cat > src/a.ts <<'EOF'\n${SHOT}\nEOF` } })).toEqual([]);
  });

  it('takes a long node -e body and skips a short one', () => {
    const [s] = extractScripts({ name: 'Bash', input: { command: `node -e '${SHOT}' | head` } });
    expect(s.name).toBe('node -e');
    expect(s.body).toBe(SHOT);
    expect(extractScripts({ name: 'Bash', input: { command: `node -e 'console.log(1)'` } })).toEqual([]);
  });
});

describe('scriptTokens', () => {
  it('keeps what the script does and drops plumbing, its own helpers, comments and ports', () => {
    const t = scriptTokens(SHOT);
    expect(t).toEqual(new Set(['call:goto', 'call:setViewportSize', 'call:waitForTimeout', 'call:screenshot', 'host:localhost']));
  });

  it('records modules, tools and SQL tables, but not relative or standard modules', () => {
    const t = scriptTokens(
      `import sharp from 'sharp';\nimport { x } from './lib.mjs';\nimport fs from 'node:fs';\nexecSync('npx prisma migrate deploy');\nfs.readFileSync('app/notes/a.ts');`,
    );
    expect([...t].sort()).toEqual(['call:execSync', 'cli:prisma migrate', 'mod:sharp']);
    expect(scriptTokens('select * from public.trails t join trail_marks m on true', 'q.sql')).toEqual(new Set(['table:trails', 'table:trail_marks']));
  });

  it('adds a path token for a tracked folder the script names, and none without the tracked folders', () => {
    const body = `fs.readFileSync('app/notes/list/a.ts');\nfs.readFileSync('docs/guide/intro.md');`;
    const trackedDirs = new Set(['app', 'app/notes', 'app/notes/list', 'docs', 'docs/guide']);
    expect(scriptTokens(body, 'x.mjs', { trackedDirs, roots: [] })).toEqual(new Set(['path:app/notes/list', 'path:docs/guide']));
    expect([...scriptTokens(body, 'x.mjs')].filter((t) => t.startsWith('path:'))).toEqual([]);
  });

  it('scriptFingerprint keeps the raw paths apart from the tokens, so the paths can be resolved later', () => {
    const f = scriptFingerprint(`read('app/notes/a.ts'); read('../escape/x'); fetch('https://maps.example.org/a/b');`);
    expect(f.paths).toEqual(['app/notes/a.ts']);
    expect([...f.tokens].filter((t) => t.startsWith('path:'))).toEqual([]);
  });
});

describe('path tokens', () => {
  const trackedDirs = new Set(['app', 'app/notes', 'app/notes/list', 'app/notes/list/rows', 'scripts', 'scripts/export', 'docs', '.tools', '.tools/hooks']);
  const roots = ['/home/ann/notes', '/home/ann/notes-wt'];

  it('is the deepest tracked folder of at most three segments', () => {
    expect(pathToken('app/notes/list/rows/a.ts', { trackedDirs })).toBe('path:app/notes/list');
    expect(pathToken('app/notes/a.ts', { trackedDirs })).toBe('path:app/notes');
    expect(pathToken('app/notes', { trackedDirs })).toBe('path:app/notes');
    expect(pathToken('app/other/a.ts', { trackedDirs })).toBe('path:app');
    expect(pathToken('scripts/export/notes.mjs', { trackedDirs })).toBe('path:scripts/export');
    expect(pathToken('.tools/hooks/guard.sh', { trackedDirs })).toBe('path:.tools/hooks');
  });

  it('is none for a file in the project root, an untracked folder or no tracked folders at all', () => {
    expect(pathToken('package.json', { trackedDirs })).toBeNull();
    expect(pathToken('vendor/lib/a.js', { trackedDirs })).toBeNull();
    expect(pathToken('app/a.ts', {})).toBeNull();
  });

  it('reads an absolute path under the main tree or a worktree of it, and no other', () => {
    expect(pathToken('/home/ann/notes/app/notes/a.ts', { trackedDirs, roots })).toBe('path:app/notes');
    expect(pathToken('/home/ann/notes-wt/scripts/export/x.mjs', { trackedDirs, roots })).toBe('path:scripts/export');
    expect(pathToken('/home/ann/notes/.claude/worktrees/feature-x/app/notes/a.ts', { trackedDirs, roots })).toBe('path:app/notes');
    expect(pathToken('/home/bob/other/app/notes/a.ts', { trackedDirs, roots })).toBeNull();
    expect(pathToken('/tmp/scratch/app/notes/a.ts', { trackedDirs, roots })).toBeNull();
  });

  it('projectRelative strips a root, a leading ./ or ../ and a shell variable prefix', () => {
    expect(projectRelative('/home/ann/notes/app/a.ts', roots)).toBe('app/a.ts');
    expect(projectRelative('./app/a.ts', roots)).toBe('app/a.ts');
    expect(projectRelative('../../app/a.ts', roots)).toBe('app/a.ts');
    expect(projectRelative('$ROOT/app/a.ts', roots)).toBe('app/a.ts');
    expect(projectRelative('${ROOT}/app/a.ts', roots)).toBe('app/a.ts');
    expect(projectRelative('/etc/app/a.ts', roots)).toBeNull();
  });

  it('pathTokens collects the distinct tokens of a list of paths', () => {
    expect(pathTokens(['app/notes/a.ts', 'app/notes/b.ts', 'docs/x.md', 'vendor/y'], { trackedDirs })).toEqual(new Set(['path:app/notes', 'path:docs']));
  });
});

describe('weights and similarity', () => {
  const units = [
    { id: 's1', tokens: ['a', 'b', 'only1'] },
    { id: 's2', tokens: ['a', 'b'] },
    { id: 's3', tokens: ['c'] },
    { id: 's4', tokens: ['c'] },
    { id: 's5', tokens: ['d'] },
    { id: 's6', tokens: ['d'] },
  ];

  it('drops tokens of a single unit and tokens most units share', () => {
    const idf = buildIdf([...units, ...units.map((u) => ({ ...u, id: `${u.id}x`, tokens: [...u.tokens, 'everywhere'] }))].concat(units.map((u) => ({ id: `${u.id}y`, tokens: ['everywhere'] }))));
    expect(idf.has('everywhere')).toBe(false);
    expect(buildIdf(units).has('only1')).toBe(false);
    expect(buildIdf(units).has('a')).toBe(true);
  });

  it('needs two shared tokens before two scripts count as alike', () => {
    const idf = buildIdf(units);
    expect(similarity(new Set(['a', 'b']), new Set(['a', 'b']), idf)).toBe(1);
    expect(similarity(new Set(['a']), new Set(['a']), idf)).toBe(0);
    expect(containment(new Set(['a', 'b']), new Set(['a', 'b', 'c', 'd']), idf)).toBe(1);
  });
});

describe('matchScriptHistory', () => {
  const shot = scriptTokens(SHOT);
  const shot2 = new Set([...shot, 'call:scrollTo']);
  const pdf = new Set(['cli:pdftotext', 'host:maps.example.org', 'call:fetchPdf']);
  const filler = Array.from({ length: 8 }, (_, k) => ({ session: `f${k}`, name: 'x.js', ts: k, tokens: new Set([`call:only${k}`, 'call:shared', `call:pair${k % 4}`]) }));
  const history = [
    { session: 'old1', name: 'capture.js', ts: 1, tokens: shot2 },
    { session: 'old2', name: 'trail-shot.js', ts: 2, tokens: shot },
    { session: 'old3', name: 'get.sh', ts: 3, tokens: pdf },
    ...filler,
  ];

  it('groups versions of one script, finds the earlier sessions that wrote it and the committed tool that covers it', () => {
    const current = [
      { session: 'now', agent: 'main', name: 'shots.js', ts: 5, tokens: shot },
      { session: 'now', agent: 'a1', name: 'shots2.js', ts: 6, tokens: shot2 },
    ];
    const committed = [{ path: 'scripts/shots/framesLib.mjs', tokens: new Set([...shot2, 'call:planFrames', 'cli:playwright-cli']) }];
    const [g, ...rest] = matchScriptHistory(current, history, committed);
    expect(rest).toEqual([]);
    expect(g.names).toEqual(['shots.js', 'shots2.js']);
    expect(g.kind).toBe(1);
    expect(g.scripts).toEqual([{ session: 'now', agent: 'main', name: 'shots.js', ts: 5 }, { session: 'now', agent: 'a1', name: 'shots2.js', ts: 6 }]);
    expect(g.earlierSessions.map((e) => e.session)).toEqual(['old1', 'old2']);
    expect(g.committed.map((c) => c.path)).toEqual(['scripts/shots/framesLib.mjs']);
  });

  it('leaves out a script with nothing distinctive to match on', () => {
    expect(matchScriptHistory([{ name: 'edit.mjs', tokens: new Set() }], history, [])).toEqual([]);
  });
});

describe('committed scripts by wall time', () => {
  const known = { scriptDirs: ['scripts'], roots: ['/home/ann/notes'] };

  test('reads the first committed script a command runs, from any checkout', () => {
    expect(committedScriptOf('node scripts/shots/capture.mjs --shot x --base http://localhost:4100', known)).toBe('scripts/shots/capture.mjs');
    expect(committedScriptOf('node /home/ann/notes/.claude/worktrees/w/scripts/export/walk.mjs --out "$S"', known)).toBe('scripts/export/walk.mjs');
    expect(committedScriptOf('node /home/ann/notes/scripts/export/walk.mjs', known)).toBe('scripts/export/walk.mjs');
    expect(committedScriptOf('cd site && node ../scripts/checks/lint-copy.mjs; echo ok', known)).toBe('scripts/checks/lint-copy.mjs');
    expect(committedScriptOf('node $ROOT/scripts/export/walk.mjs', known)).toBe('scripts/export/walk.mjs');
    expect(committedScriptOf('B=/tmp/b; node scripts/export/walk.mjs --list && node scripts/shots/capture.mjs d', known)).toBe('scripts/export/walk.mjs');
    expect(committedScriptOf('npx vitest run scripts/export', known)).toBeNull();
    expect(committedScriptOf('cat scripts/export/README.md', known)).toBeNull();
    expect(committedScriptOf(undefined, known)).toBeNull();
  });

  test('does not count a script outside the script folders, in a scratch folder or in another project', () => {
    expect(committedScriptOf('node /tmp/work/scratchpad/scripts/fetch.mjs', known)).toBeNull();
    expect(committedScriptOf('node /home/bob/other/scripts/export/walk.mjs', known)).toBeNull();
    expect(committedScriptOf('node site/scripts/export/walk.mjs', known)).toBeNull();
    expect(committedScriptOf('node scripts/export/walk.mjs', { scriptDirs: ['tools'], roots: known.roots })).toBeNull();
    expect(committedScriptOf('node scripts/export/walk.mjs', {})).toBeNull();
  });

  test('takes the script folders from the settings: several, nested, with a trailing slash', () => {
    const dirs = { scriptDirs: ['tools/', 'dev/bin'], roots: known.roots };
    expect(committedScriptOf('python3 tools/fetch.py', dirs)).toBe('tools/fetch.py');
    expect(committedScriptOf('sh dev/bin/setup.sh', dirs)).toBe('dev/bin/setup.sh');
    expect(committedScriptOf('sh dev/other.sh', dirs)).toBeNull();
  });

  test('reads a call of an installed plugin dispatcher as its tool, in command position only', () => {
    const k = { ...known, dispatchers: ['plotter', 'trail-kit'] };
    expect(committedScriptOf('plotter render /tmp/x --base http://localhost:4100 --pages /', k)).toBe('plotter render');
    expect(committedScriptOf('cd site && trail-kit measure --base http://localhost:4100 --pages / --overflow', k)).toBe('trail-kit measure');
    expect(committedScriptOf('/home/ann/repos/trail-kit/plugins/trail-kit/bin/trail-kit crop a.png b.png --rect 0,0,10,10', k)).toBe('trail-kit crop');
    expect(committedScriptOf(`PW_SESSION=w PW="npx --no-install playwright-cli" plotter walk 'Next' 'Done'`, k)).toBe('plotter walk');
    expect(committedScriptOf('B=/tmp/b; plotter image generate scenes "a map" && plotter prepare a.png b.webp', k)).toBe('plotter image');
    expect(committedScriptOf('node scripts/export/walk.mjs --list; plotter render --routes /', k)).toBe('scripts/export/walk.mjs');
    expect(committedScriptOf('plotter render --routes / && node scripts/export/walk.mjs --list', k)).toBe('plotter render');
    expect(committedScriptOf('grep -rn plotter scripts', k)).toBeNull();
    expect(committedScriptOf('cat plotter.json', k)).toBeNull();
    expect(committedScriptOf('ls ~/repos/plotter/plugins', k)).toBeNull();
    expect(committedScriptOf('plotter --help', k)).toBeNull();
    expect(committedScriptOf('plotter render x', { ...known, dispatchers: [] })).toBeNull();
  });

  test('escapes a dispatcher name that holds regular-expression characters', () => {
    expect(committedScriptOf('a.b run x', { dispatchers: ['a.b'] })).toBe('a.b run');
    expect(committedScriptOf('axb run x', { dispatchers: ['a.b'] })).toBeNull();
  });

  test('committedRunsOf: the tools a command runs, not the ones it only names', () => {
    const k = { ...known, dispatchers: ['trail-kit'] };
    expect(committedRunsOf('node scripts/shots/capture.mjs && bash scripts/export/pack.sh', k)).toEqual(['scripts/shots/capture.mjs', 'scripts/export/pack.sh']);
    expect(committedRunsOf('for t in a b; do node scripts/shots/capture.mjs $t; done', k)).toEqual(['scripts/shots/capture.mjs']);
    expect(committedRunsOf('if node scripts/a.mjs; then node scripts/b.mjs; else node scripts/c.mjs; fi', k)).toEqual(['scripts/a.mjs', 'scripts/b.mjs', 'scripts/c.mjs']);
    expect(committedRunsOf('OUT=$(node scripts/a.mjs --json)', k)).toEqual(['scripts/a.mjs']);
    expect(committedRunsOf('trail-kit validate route.gpx', k)).toEqual(['trail-kit validate']);
    for (const named of ['cat scripts/a.mjs', 'grep -n fetch scripts/a.mjs', 'node /tmp/a.mjs', 'npx vitest run scripts/a.test.mjs', undefined]) expect(committedRunsOf(named, k), named).toEqual([]);
  });

  test('adds the time up per script across sessions, ranks by total, and splits out the current sessions', () => {
    const rows = scriptTimeTable(
      [
        { script: 'plotter render', session: 'a', ms: 90_000 },
        { script: 'plotter render', session: 'b', ms: 50_000 },
        { script: 'plotter render', session: 'b', ms: 70_000 },
        { script: 'plotter crop', session: 'a', ms: 300 },
        { script: 'plotter crop', session: 'a', ms: Number.NaN },
      ],
      new Set(['b']),
    );
    expect(rows.map((r) => r.script)).toEqual(['plotter render', 'plotter crop']);
    expect(rows[0]).toEqual({
      script: 'plotter render',
      calls: 3,
      sessions: 2,
      totalMs: 210_000,
      medianMs: 70_000,
      maxMs: 90_000,
      currentCalls: 2,
      currentMs: 120_000,
    });
    expect(rows[1].calls).toBe(1);
  });
});

describe('externalTargetsOf', () => {
  test('expands --base and --pages into one target per page, dropping www and the trailing slash', () => {
    expect(
      externalTargetsOf('plotter render /s/ref --base https://www.maps.example.org --pages /,/pricing/ --viewports 1366x768 --slices'),
    ).toEqual(['maps.example.org/', 'maps.example.org/pricing']);
  });

  test('keeps a bare outside URL with its path and leaves the query off', () => {
    expect(externalTargetsOf('node scripts/export/fetch.mjs get "https://example.org/a/guide.pdf?x=1"')).toEqual([
      'example.org/a/guide.pdf',
    ]);
  });

  test('ignores local servers, so a run against this checkout reaches nothing outside', () => {
    expect(externalTargetsOf('plotter render d --base http://localhost:4100 --pages /,/pricing/')).toEqual([]);
    expect(externalTargetsOf('plotter measure --base http://127.0.0.1:4100 --pages /')).toEqual([]);
    expect(externalTargetsOf(undefined)).toEqual([]);
  });
});

describe('repeatedExternalInputs', () => {
  const call = (session, target, ms = 1000, ts = 1) => ({ script: 'plotter render', session, ts, ms, targets: [target] });

  test('lists a script and target fetched in at least three sessions, with what this session did of it', () => {
    const rows = repeatedExternalInputs(
      [call('a', 'hosted.example/', 1000, 10), call('b', 'hosted.example/', 2000, 30), call('c', 'hosted.example/', 3000, 20), call('c', 'hosted.example/'), call('a', 'other.example/'), call('b', 'other.example/')],
      new Set(['c']),
    );
    expect(rows).toEqual([
      { script: 'plotter render', target: 'hosted.example/', calls: 4, sessions: 3, totalMs: 7000, firstTs: 1, lastTs: 30, currentCalls: 2 },
    ]);
  });

  test('skips calls with no outside target', () => {
    expect(repeatedExternalInputs([{ script: 's.mjs', session: 'a', ts: 1, ms: 1 }], new Set(), { minSessions: 1 })).toEqual([]);
  });
});

describe('historyCacheKey', () => {
  const base = { source: 'code', scriptDirs: ['scripts', 'tools'], dispatchers: ['plotter'], mainTree: '/home/ann/notes' };

  test('is the same for the same inputs, whatever the order of the lists', () => {
    expect(historyCacheKey(base)).toBe(historyCacheKey({ ...base, scriptDirs: ['tools', 'scripts'] }));
  });

  test('changes with the fingerprint code, the script folders, the dispatchers and the main tree', () => {
    const key = historyCacheKey(base);
    for (const change of [{ source: 'code2' }, { scriptDirs: ['scripts'] }, { dispatchers: [] }, { mainTree: '/home/ann/other' }]) {
      expect(historyCacheKey({ ...base, ...change })).not.toBe(key);
    }
    expect(CACHE_FORMAT).toBeGreaterThan(1);
  });
});

describe('scriptRunsIn', () => {
  const roots = ['/work/trail'];
  const runs = (cmd, opts = {}) => scriptRunsIn(cmd, { roots, ...opts });

  test('a script named after an interpreter, flags and runner words allowed between', () => {
    expect(runs('node scripts/export.mjs --all')).toEqual(['scripts/export.mjs']);
    expect(runs('bash tools/pack.sh')).toEqual(['tools/pack.sh']);
    expect(runs('node --max-old-space-size=4096 scripts/export.mjs')).toEqual(['scripts/export.mjs']);
    expect(runs('npx tsx tools/lint.ts')).toEqual(['tools/lint.ts']);
    expect(runs('deno run -A tools/sync.ts')).toEqual(['tools/sync.ts']);
    expect(runs('FOO=1 python3 tools/plot.py data.csv')).toEqual(['tools/plot.py']);
  });

  test('a script run directly needs a path that names its folder', () => {
    expect(runs('./tools/pack.sh')).toEqual(['tools/pack.sh']);
    expect(runs('/work/trail/tools/pack.sh')).toEqual(['tools/pack.sh']);
    expect(runs('$ROOT/tools/pack.sh')).toEqual(['tools/pack.sh']);
    expect(runs('tools/pack.sh')).toEqual([]);
  });

  test('a script only mentioned is not a run', () => {
    expect(runs('cat scripts/export.mjs')).toEqual([]);
    expect(runs('grep -n main scripts/export.mjs')).toEqual([]);
    expect(runs('npx vitest run src/notes/list.test.ts')).toEqual([]);
    expect(runs('git add \\\n  src/notes/list.ts \\\n  src/notes/map.ts')).toEqual([]);
  });

  test('a separator inside quotes, a heredoc body and a script piped in on stdin are not runs', () => {
    expect(runs('grep -n "a\\|b\\| " /work/trail/src/notes/list.ts')).toEqual([]);
    expect(runs('echo "x; node scripts/a.mjs"')).toEqual([]);
    expect(runs("cat > notes.txt <<'EOF'\nnode scripts/a.mjs\nEOF\nnode scripts/b.mjs")).toEqual(['scripts/b.mjs']);
    expect(runs("python3 -I - tools/data.py <<'EOF'\nprint(1)\nEOF")).toEqual([]);
  });

  test('every script of a chained command, in command position', () => {
    expect(runs('node scripts/a.mjs && bash tools/b.sh | tee out.txt; (node scripts/c.mjs)')).toEqual(['scripts/a.mjs', 'tools/b.sh', 'scripts/c.mjs']);
  });

  test('a relative path is resolved against the working folder, and a cd moves it', () => {
    expect(runs('node scripts/export.mjs', { cwd: '/work/trail/apps/site' })).toEqual(['apps/site/scripts/export.mjs']);
    expect(runs('cd apps/site && node scripts/export.mjs')).toEqual(['apps/site/scripts/export.mjs']);
    expect(runs('cd /work/trail/apps/site && node scripts/export.mjs', { cwd: '/elsewhere' })).toEqual(['apps/site/scripts/export.mjs']);
    expect(runs('cd "$ROOT" && node scripts/export.mjs', { cwd: '/work/trail/apps/site' })).toEqual(['scripts/export.mjs']);
    expect(runs('node ../tools/pack.mjs', { cwd: '/work/trail/apps' })).toEqual(['tools/pack.mjs']);
  });

  test('a path that leaves the project, or a working folder outside it, counts for nothing', () => {
    expect(runs('node /usr/lib/x/run.mjs')).toEqual([]);
    expect(runs('node scripts/export.mjs', { cwd: '/elsewhere' })).toEqual([]);
    expect(runs('node ../../x.mjs', { cwd: '/work/trail' })).toEqual([]);
  });

  test('a worktree of the project is the project', () => {
    expect(runs('node /work/trail/.claude/worktrees/feature/scripts/export.mjs')).toEqual(['scripts/export.mjs']);
    expect(runs('node scripts/export.mjs', { cwd: '/work/trail/.claude/worktrees/feature' })).toEqual(['scripts/export.mjs']);
  });

  test('not a command at all', () => {
    expect(runs(undefined)).toEqual([]);
    expect(runs('')).toEqual([]);
  });
});

describe('the skills a session listed, invoked and typed', () => {
  const listing = (names) => ({ type: 'attachment', attachment: { type: 'skill_listing', content: names.map((n) => `- ${n}: what ${n} is for`).join('\n') } });
  const skillCall = (skill) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill } }] } });
  const typed = (name) => ({ type: 'user', message: { content: `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>` } });
  const use = (lines) => lines.reduce((acc, o) => addSkillUse(acc, o), { listed: {}, invoked: [], typed: [] });

  it('reads the listing with each line\'s characters, the Skill calls and the typed slash commands', () => {
    const u = use([listing(['gpx-export-check', 'hikes:trail-summary']), skillCall('gpx-export-check'), typed('release-notes'), { type: 'user', isMeta: true, message: { content: '<command-name>/not-typed</command-name>' } }]);
    expect(u.listed).toEqual({ 'gpx-export-check': 'gpx-export-check: what gpx-export-check is for'.length + 3, 'hikes:trail-summary': 'hikes:trail-summary: what hikes:trail-summary is for'.length + 3 });
    expect(u.invoked).toEqual(['gpx-export-check']);
    expect(u.typed).toEqual(['release-notes']);
  });

  it('lists a skill as idle when sessions enough listed it and the model never invoked it, typed or not', () => {
    const names = ['gpx-export-check', 'release-notes', 'press-kit', 'hikes:trail-summary'];
    const entries = [
      { session: 's1', ...use([listing(names), skillCall('gpx-export-check')]) },
      { session: 's2', ...use([listing(names), typed('release-notes')]) },
      { session: 's3', ...use([listing(names), skillCall('trail-summary')]) },
      { session: 's3', ...use([listing(['press-kit'])]) },
    ];
    const r = idleSkills(entries);
    expect(r).toMatchObject({ sessions: 3, listed: 4, invokedByModel: 2 });
    expect(r.idle.map((s) => [s.name, s.sessions, s.typed])).toEqual([['release-notes', 3, 1], ['press-kit', 3, 0]]);
    expect(idleSkills(entries, { minSessions: 4 }).idle).toEqual([]);
  });
});

describe('skillHome', () => {
  const has = { project: (n) => n === 'gpx-export-check', user: (n) => n === 'my-notes' };
  it('tells the project\'s skills from the user\'s, a plugin\'s and the rest', () => {
    expect(skillHome('gpx-export-check', has)).toBe('project');
    expect(skillHome('my-notes', has)).toBe('user');
    expect(skillHome('hikes:trail-summary', has)).toBe('plugin');
    expect(skillHome('dataviz', has)).toBe('plugin or built-in');
  });
});

describe('a call that failed on a name that does not exist', () => {
  it('tells a missing command or file from other failures', () => {
    expect(isMissingName("Exit code 2\ntrail-kit: unknown command 'validate'. Run `trail-kit --help` for the commands.")).toBe(true);
    expect(isMissingName('Exit code 127\nbash: scripts/check-offline.sh: No such file or directory')).toBe(true);
    expect(isMissingName('Exit code 127 zsh: command not found: trailctl')).toBe(true);
    expect(isMissingName('Exit code 1\n Test Files  1 failed (42)')).toBe(false);
    expect(isMissingName('PreToolUse:Bash hook error: deploy-guard: production deploys run from the release workflow')).toBe(false);
  });

  it('counts a chained call only where its error names the program', () => {
    // A later command of the chain found nothing: not the called name's failure.
    expect(errorNamesCall('session-retro setup --script-dir plugins 2>&1 | tail -5; ls .claude/session-retro.md', 'Exit code 1 wrote session-retro.json ls: .claude/session-retro.md: No such file or directory', 'session-retro setup')).toBe(false);
    expect(errorNamesCall('trail-kit validate x.gpx | head', "trail-kit: unknown command 'validate'.", 'trail-kit validate')).toBe(true);
    expect(errorNamesCall('bash scripts/check-offline.sh; echo done', 'bash: scripts/check-offline.sh: No such file or directory', 'scripts/check-offline.sh')).toBe(true);
    expect(errorNamesCall('trailctl status && ls', 'zsh: command not found: trailctl', 'trailctl status')).toBe(true);
    // One command: its error is its own.
    expect(errorNamesCall('trailctl status', 'Exit code 127', 'trailctl status')).toBe(true);
  });

  it('names a call by its program and subcommand, or by the script it runs', () => {
    expect(calledName('trail-kit validate exports/PN-14.gpx')).toBe('trail-kit validate');
    expect(calledName('bash scripts/check-offline.sh')).toBe('scripts/check-offline.sh');
    expect(calledName('TZ=UTC node scripts/seed-trails.mjs --all')).toBe('scripts/seed-trails.mjs');
    expect(calledName('npm run export-gpx && git status')).toBe('npm run');
    expect(calledName('trail-kit --help')).toBeNull();
    expect(calledName('trail-kit exports/PN-14.gpx')).toBeNull();
    expect(calledName('python3 -m trailkit')).toBeNull();
    expect(calledName('"$HOME/bin/x"')).toBeNull();
    expect(calledName('')).toBeNull();
  });

  it('counts the earlier sessions where each name failed, leaving out the current ones', () => {
    const rows = failedNameHistory(
      [
        { name: 'trail-kit validate', ts: Date.parse('2026-11-04T09:10:00Z'), session: 's1' },
        { name: 'trail-kit validate', ts: Date.parse('2026-11-24T11:20:00Z'), session: 's2' },
        { name: 'trail-kit validate', ts: Date.parse('2026-11-24T11:21:00Z'), session: 's2' },
        { name: 'trail-kit validate', ts: Date.parse('2026-11-27T08:16:00Z'), session: 'now' },
        { name: 'scripts/check-offline.sh', ts: null, session: 's1' },
      ],
      new Set(['now']),
    );
    expect(rows.map((r) => [r.name, r.sessions, r.calls])).toEqual([
      ['trail-kit validate', 2, 3],
      ['scripts/check-offline.sh', 1, 1],
    ]);
    expect(new Date(rows[0].firstTs).toISOString().slice(0, 10)).toBe('2026-11-04');
    expect(new Date(rows[0].lastTs).toISOString().slice(0, 10)).toBe('2026-11-24');
  });
});

describe('commandRuns', () => {
  const run = (command, at, stop = null) => ({ command, at, until: null, stop, next: null });
  const stopAt = (ts) => ({ ts, tool: 'AskUserQuestion', question: 'Which layout should the PN-14 card take?' });
  const current = { session: 's-now', cost: 100, commits: 0, run: run('/trail-card', 30, stopAt(37)) };

  it('lists the sessions the same command opened, oldest first, this one marked, with their cost together and how many were stopped', () => {
    const earlier = [
      { session: 's-2', cost: 110, commits: 0, run: run('/trail-card', 20, stopAt(27)) },
      { session: 's-x', cost: 500, commits: 1, run: run('/check-feed', 15) },
      { session: 's-1', cost: 90, commits: 2, run: run('/trail-card', 10) },
      { session: 's-p', cost: 70, commits: 1, run: null },
    ];
    const r = commandRuns(current, earlier);
    expect(r.command).toBe('/trail-card');
    expect(r.sessions.map((x) => x.session)).toEqual(['s-1', 's-2', 's-now']);
    expect(r.sessions.map((x) => Boolean(x.current))).toEqual([false, false, true]);
    expect(r.cost).toBe(300);
    expect(r.carried).toBe(0);
    expect(r.stopped).toBe(2);
  });

  it('adds up what the sessions of the command carried', () => {
    const earlier = [{ session: 's-1', cost: 90, carried: 50, commits: 2, run: run('/trail-card', 10) }];
    expect(commandRuns({ ...current, carried: 60 }, earlier).carried).toBe(110);
  });

  it('is this session alone when no other session ran its command, and null when no command opened it', () => {
    expect(commandRuns(current, [{ ...current }]).sessions).toHaveLength(1);
    expect(commandRuns({ session: 's-now', cost: 100, commits: 0, run: null }, [])).toBeNull();
  });
});

describe('programsIn', () => {
  const roots = ['/home/ann/trailnotes'];
  it('names scripts by their path and other programs with their subcommand, in a loop and behind a variable too', () => {
    expect(programsIn('cd src && node --no-warnings /home/ann/trailnotes/scripts/cold-read.mjs a=a.png | tail -3', { roots })).toEqual(['scripts/cold-read.mjs']);
    expect(programsIn('for s in a b; do KIT=1 trail-kit describe $s.png; done')).toEqual(['trail-kit describe']);
    expect(programsIn('R=/opt/kit; T=$R/bin/trail-kit\n"$T" describe a.png')).toEqual(['trail-kit describe']);
    expect(programsIn('npx tsx scripts/read.ts && claude -p "Say hi"')).toEqual(['scripts/read.ts', 'claude']);
  });
  it('leaves out what only reads or moves files, and inline code', () => {
    expect(programsIn("cat out.txt | grep -c x; mkdir -p a; python3 - <<'E'\nprint('$0.10')\nE\nnode -e 'x()'; git log")).toEqual([]);
    expect(programsIn(undefined)).toEqual([]);
  });
});
