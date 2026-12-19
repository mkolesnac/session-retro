/**
 * The profile command end to end: the CLI as a child process against a fixture
 * project (tests/fixtures/projects/trailnotes): a repository with a run manifest and
 * one committed script, and transcripts for a main session with two subagents, an
 * earlier session of the same run, an older session that wrote the same throwaway
 * script, and a session of another project whose folder name starts with this
 * project's slug.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { BIN, cleanup, git, PLUGIN_ROOT, tempDir } from '../../tests/helpers.mjs';
import { projectSlug } from '../../lib/projectRoot.mjs';

afterAll(cleanup);

const FIXTURE = join(PLUGIN_ROOT, 'tests', 'fixtures', 'projects', 'trailnotes');
const MAIN = '11111111-aaaa-4aaa-8aaa-000000000001';
const EARLIER = '22222222-bbbb-4bbb-8bbb-000000000002';
const OTHER = '44444444-dddd-4ddd-8ddd-000000000004';

let repo;
let projects;
let home;
let tmp;
let slug;

beforeAll(() => {
  repo = tempDir('sr-trail-');
  cpSync(join(FIXTURE, 'repo'), repo, { recursive: true });
  git(['init', '-q', '-b', 'main'], repo);
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'trail notes'], repo);
  slug = projectSlug(repo);
  projects = tempDir('sr-projects-');
  cpSync(join(FIXTURE, 'transcripts'), join(projects, slug), { recursive: true });
  // The other project's folder starts with this project's slug but is not named by it.
  mkdirSync(join(projects, `${slug}-other`));
  cpSync(join(projects, slug, 'other'), join(projects, `${slug}-other`), { recursive: true });
  home = tempDir('sr-home-');
  tmp = tempDir('sr-tmp-');
});

function profile(args = [], { session = MAIN, cwd = repo, env = {} } = {}) {
  const r = spawnSync(BIN, ['profile', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      TMPDIR: tmp,
      SESSION_RETRO_PROJECTS_DIR: projects,
      CLAUDE_CONFIG_DIR: '',
      ...(session === null ? { CLAUDE_CODE_SESSION_ID: '' } : { CLAUDE_CODE_SESSION_ID: session }),
      ...env,
    },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('session-retro profile', () => {
  test('profiles the session with its subagents, the run it spans, its script history and the full JSON', () => {
    const r = profile(['--settings', join(FIXTURE, 'settings.json')]);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.out).toContain(`# Session ${MAIN}`);

    // the run: the earlier session joins as main@<id>
    expect(r.out).toContain('run runs/r1/run.json spans 2 sessions; 1 earlier one(s) are included as main@<id>');
    // the earlier session's main thread counts among the agents, under the name main@<id8>
    expect(r.out).toContain('subagents 3');
    expect(r.out).toContain('main thread of earlier session 22222222');
    expect(r.out).toMatch(/\n\s*\d+%.*main@22 \[main\]/);

    // the per-agent table
    const table = r.out.slice(r.out.indexOf('## Agents by cost'));
    expect(table).toMatch(/\[Explore\] Survey the export script/);
    expect(table).toMatch(/\[Explore\] Check the page layout/);

    // the sibling briefs share most of their text
    expect(r.out).toContain('## Sibling briefs sharing');

    // what the user said after the first message
    expect(r.out).toContain('no, keep the elevation line in the export');

    // no brief was started twice: the section says so
    expect(r.out).toMatch(/## Checks run again: one brief started again by the agent that started it \(0 briefs, 0 runs again\)\nnone/);

    // the script history: the throwaway script was written in this run and in the older session
    expect(r.out).toMatch(/## Throwaway scripts this session wrote, against the last 30 days \(1 sessions, 1 scripts\)/);
    expect(r.out).toMatch(/2 script\(s\) written · 1 kind\(s\) distinctive enough to compare · 1 with a precedent/);
    expect(r.out).toContain('earlier: 1 session(s)');
    expect(r.out).toContain('## Committed scripts by wall time');

    // the last line is the JSON profile
    const last = r.out.trimEnd().split('\n').at(-1);
    expect(last).toBe(`full profile: ${join(tmp, 'session-retro', `${MAIN}.json`)}`);
    const full = JSON.parse(readFileSync(last.replace('full profile: ', ''), 'utf8'));
    expect(full.session).toBe(MAIN);
    // the run's other session is marked on its agents, and each script kind has the number the report prints
    expect(full.agents.find((a) => a.id === 'main@22222222').session).toMatch(/^22222222/);
    expect(full.agents.find((a) => a.id === 'main').session).toBeUndefined();
    expect(full.scripts.groups.map((g) => g.kind)).toEqual([1]);
    expect(full.rechecks).toEqual([]);
    expect(r.out).toMatch(/\nkind 1: /);
    expect(full.agents.map((a) => a.id)).toEqual(expect.arrayContaining(['main', 'a1b2c3d4e5f6a7b8', 'c9d8e7f6a5b4c3d2', 'main@22222222']));
  });

  test('keeps the script-history cache per project under the user state folder', () => {
    profile(['--settings', join(FIXTURE, 'settings.json')]);
    expect(existsSync(join(home, '.cache', 'session-retro', slug, 'script-history-cache.json'))).toBe(true);
    expect(existsSync(join(tmp, 'session-retro', 'script-history-cache.json'))).toBe(false);
  });

  test('a project with no settings file profiles on the defaults and finds no run', () => {
    const r = profile();
    expect(r.code).toBe(0);
    expect(r.out).toContain('## Agents by cost');
    expect(r.out).not.toMatch(/ spans \d+ sessions/);
    expect(r.out).toContain('1 script(s) written');
  });

  test('counts the agents a workflow started, as a run of their own', () => {
    const root = tempDir('sr-workflow-');
    cpSync(join(projects, slug), join(root, slug), { recursive: true });
    const before = profile([], { env: { SESSION_RETRO_PROJECTS_DIR: root } });
    expect(before.out).toContain('· subagents 2 (');
    expect(before.out).not.toContain('workflow run');

    const sub = join(root, slug, MAIN, 'subagents');
    const wf = join(sub, 'workflows', 'wf_one');
    mkdirSync(wf, { recursive: true });
    for (const id of ['w1', 'w2']) {
      cpSync(join(sub, 'agent-c9d8e7f6a5b4c3d2.jsonl'), join(wf, `agent-${id}.jsonl`));
      writeFileSync(join(wf, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'workflow-subagent', description: 'judge the page', spawnDepth: 1 }));
    }
    writeFileSync(join(wf, 'journal.jsonl'), '{"type":"started"}\n');

    const r = profile([], { env: { SESSION_RETRO_PROJECTS_DIR: root } });
    expect(r.err).toBe('');
    expect(r.out).toContain('· subagents 4 (');
    expect(r.out).toContain('subagents by depth: d1=4 · 2 of them started by 1 workflow run · ');
    expect(r.out).toMatch(/\[workflow-subagent\] judge the page/);
    // one label for several agents is the script's design, not a rerun
    expect(r.out).not.toContain('## Subagent descriptions spawned more than once');
    // the two share their whole brief; neither is paired with an agent the main thread started
    const briefs = r.out.slice(r.out.indexOf('## Sibling briefs sharing')).split('\n\n')[0];
    expect(briefs).toMatch(/100%  w1 .*↔  w2 /);
    expect(briefs.split('\n').filter((l) => /\bw[12] /.test(l))).toHaveLength(1);
    const full = JSON.parse(readFileSync(join(tmp, 'session-retro', `${MAIN}.json`), 'utf8'));
    expect(full.agents.filter((a) => a.workflow === 'wf_one').map((a) => a.id)).toEqual(['w1', 'w2']);
  });

  test('counts an earlier session under a failed name only when its error is about that name', () => {
    const root = tempDir('sr-failed-names-');
    const line = (o) => JSON.stringify({ cwd: repo, timestamp: new Date().toISOString(), ...o });
    const session = (id, command, error) => {
      const use = { type: 'tool_use', id: `tu_${id}`, name: 'Bash', input: { command } };
      const usage = { input_tokens: 4, cache_creation_input_tokens: 900, cache_read_input_tokens: 12000, output_tokens: 60 };
      mkdirSync(join(root, slug), { recursive: true });
      writeFileSync(join(root, slug, `${id}.jsonl`), [
        line({ type: 'user', message: { role: 'user', content: 'Export PN-14.' } }),
        line({ type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Run `trail-kit validate` on the file.' }] } }),
        line({ type: 'assistant', message: { id: `msg_${id}`, role: 'assistant', model: 'm', content: [use], usage } }),
        line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: error, is_error: true }] } }),
      ].join('\n'));
    };
    const unknown = "Exit code 2\ntrail-kit: unknown command 'validate'.";
    session('55555555-0000-4000-8000-000000000001', 'trail-kit validate a.gpx', unknown);
    session('55555555-0000-4000-8000-000000000002', 'trail-kit validate a.gpx | head', unknown);
    // validate ran here: a later command of the chain found nothing
    session('55555555-0000-4000-8000-000000000003', 'trail-kit validate a.gpx; ls exports/old', 'Exit code 1\na.gpx: valid\nls: exports/old: No such file or directory');
    const now = '55555555-0000-4000-8000-000000000009';
    session(now, 'trail-kit validate a.gpx', unknown);
    const r = profile(['--session', now], { env: { SESSION_RETRO_PROJECTS_DIR: root } });
    expect(r.err).toBe('');
    const part = r.out.slice(r.out.indexOf('## Failed on a name that does not exist')).split('\n\n')[0];
    expect(part).toContain('trail-kit validate');
    expect(part).toContain('earlier: 2 session(s)');
  });

  test('--top limits the rows of a section', () => {
    const r = profile(['--top', '1', '--settings', join(FIXTURE, 'settings.json')]);
    const section = r.out.slice(r.out.indexOf('share  cost'));
    const rows = section.slice(0, section.indexOf('\n\n')).split('\n').filter((l) => /^\s*\d+%/.test(l));
    expect(rows).toHaveLength(1);
  });

  test('without a session id, or for a session of no transcript folder of the project, it exits 1 with a reason', () => {
    const none = profile([], { session: null });
    expect(none.code).toBe(1);
    expect(none.err).toContain('CLAUDE_CODE_SESSION_ID is not set');
    const other = profile([], { session: OTHER });
    expect(other.code).toBe(1);
    expect(other.err).toContain(`no transcript for session ${OTHER}`);
  });

  test('--session profiles an earlier session of the project, not the one the command runs in', () => {
    const r = profile(['--session', EARLIER], { session: 'a-session-with-no-transcript' });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.out).toContain(`# Session ${EARLIER}`);
    expect(existsSync(join(tmp, 'session-retro', `${EARLIER}.json`))).toBe(true);
    // the flag wins over the variables that name a fixture session
    const flagged = profile(['--session', EARLIER], { env: { SESSION_RETRO_SESSION_ID: MAIN } });
    expect(flagged.out).toContain(`# Session ${EARLIER}`);
  });

  test('--previous profiles the session the /clear that started this one ended, as the watcher recorded it', () => {
    const own = tempDir('sr-home-');
    const watch = join(own, '.cache', 'session-retro', slug, 'watch');
    mkdirSync(watch, { recursive: true });
    const at = Date.parse('2025-03-04T10:00:20Z');
    writeFileSync(join(watch, 'clears.jsonl'), `${JSON.stringify({ event: 'start', session: 'just-cleared', at: at + 300 })}\n${JSON.stringify({ event: 'end', session: EARLIER, at })}\n`);
    const r = profile(['--previous'], { session: 'just-cleared', env: { HOME: own } });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    const [heading, line] = r.out.split('\n');
    expect(heading).toBe(`# Session ${EARLIER}`);
    expect(line).toBe('previous session: the one the /clear that started this session ended, at 2025-03-04 10:00 UTC; first message "build the notes export"');
    expect(JSON.parse(readFileSync(join(tmp, 'session-retro', `${EARLIER}.json`), 'utf8')).previous).toEqual({ how: 'clear', at, close: [], flag: true });
  });

  test('with neither flag, a session that did nothing before the retro began profiles the session before it', () => {
    const fresh = '55555555-eeee-4eee-8eee-000000000005';
    const lines = [
      { type: 'user', timestamp: '2025-03-04T10:30:00Z', message: { role: 'user', content: '<command-message>session-retro:retro</command-message>\n<command-name>/session-retro:retro</command-name>' } },
      { type: 'assistant', timestamp: '2025-03-04T10:30:04Z', message: { id: 'm1', model: 'model-large', usage: { input_tokens: 4, cache_creation_input_tokens: 900, cache_read_input_tokens: 15000, output_tokens: 60 }, content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'session-retro config show --json' } }] } },
    ];
    const dir = join(projects, slug);
    writeFileSync(join(dir, `${fresh}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    try {
      const r = profile([], { session: fresh });
      expect(r.err).toBe('');
      const [heading, line] = r.out.split('\n');
      expect(heading).toBe(`# Session ${MAIN}`);
      expect(line).toMatch(/^previous session, profiled because this session did nothing before the retro began: no \/clear links one/);
      // named by --session, or a session that did work first, it is the session itself
      expect(profile(['--session', fresh]).out.split('\n')[0]).toBe(`# Session ${fresh}`);
      expect(profile([]).out.split('\n')[1]).not.toMatch(/^previous session/);
    } finally {
      rmSync(join(dir, `${fresh}.jsonl`));
    }
  });

  test('--previous with no /clear link profiles the newest other session, and names those that ended within 15 minutes before it', () => {
    const r = profile(['--previous'], { session: 'opened-afresh' });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    const [heading, line] = r.out.split('\n');
    expect(heading).toBe(`# Session ${MAIN}`);
    expect(line).toMatch(/^previous session: no \/clear links one to this session, so this is the newest other session of the project, ended 2025-03-04 10:06 UTC; first message ".+"\. Also ended within 15 minutes before it: /);
    for (const id of [EARLIER, '33333333-cccc-4ccc-8ccc-000000000003']) expect(line).toContain(`${id} (ended 2025-03-04 10:00 UTC, `);
  });

  test('an invalid settings file exits 1 naming the key; a wrong flag exits 2', () => {
    const bad = join(tempDir('sr-bad-'), 'bad.json');
    spawnSync('sh', ['-c', `printf '{"version":1,"scriptDirs":"scripts"}' > '${bad}'`]);
    const invalid = profile(['--settings', bad]);
    expect(invalid.code).toBe(1);
    expect(invalid.err).toContain('scriptDirs: expected array');
    expect(profile(['--bogus', 'x']).code).toBe(2);
    expect(profile(['--session', '../x']).code).toBe(2);
    expect(profile(['--session']).code).toBe(2);
    expect(profile(['--session', EARLIER, '--previous']).code).toBe(2);
    expect(profile(['--top']).code).toBe(2);
    expect(profile(['--settings', join(tmp, 'nope.json')]).code).toBe(1);
  });

  test('--help prints the usage from the header and names the flags', () => {
    const r = spawnSync(BIN, ['profile', '--help'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('session-retro profile [--session <id> | --previous] [--top 15] [--history-days 30] [--settings <file>]');
  });
});
