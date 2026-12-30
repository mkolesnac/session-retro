/**
 * The eval cases under evals/ (run by `claude plugin eval`, never by `npm test`): their
 * committed fixture files are what evals/fixtures.mjs writes, and each case's scaffold,
 * run in an empty folder as the eval runs it, gives the profiler a session it reads, with
 * the signal the case plants. A case whose fixture stopped profiling would score the
 * retro on nothing; this test catches it for free.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { buildCases, EVALS_DIR, PLANNER_PASSAGES, PLANNER_SESSIONS, PLANNER_SETS } from '../evals/fixtures.mjs';
import { parseLine, transcriptCost, usageBuckets, weightedCost } from '../tools/profile/sessionLib.mjs';
import { RECORD } from '../evals/file-watch/watch.mjs';
import { stage } from '../evals/stage.mjs';
import { BIN, cleanup, tempDir } from './helpers.mjs';

afterAll(cleanup);

const cases = buildCases();
const PACK_SCRIPTS = { tiles: 'render-tiles.mjs', elevation: 'elevation-profile.mjs', notes: 'bundle-notes.mjs', photos: 'resize-photos.mjs' };

/** The case's session profiled as the retro reaches it: through the case's variable, or by `--session` for a case whose prompt names it. */
function profileCase({ name, sessionId, byId }) {
  const work = tempDir('sr-eval-');
  const scaffold = spawnSync('bash', [join(EVALS_DIR, name, 'scaffold.sh')], { cwd: work, encoding: 'utf8' });
  expect(scaffold.status, scaffold.stderr).toBe(0);
  const env = { ...process.env, HOME: tempDir('sr-eval-home-'), EVAL_SESSION_RETRO_PROJECTS_DIR: '.transcripts', CLAUDE_CODE_SESSION_ID: 'the-eval-run-s-own' };
  if (!byId) env.EVAL_SESSION_RETRO_SESSION_ID = sessionId;
  delete env.SESSION_RETRO_PROJECTS_DIR;
  delete env.SESSION_RETRO_SESSION_ID;
  if (byId) delete env.EVAL_SESSION_RETRO_SESSION_ID;
  delete env.CLAUDE_CONFIG_DIR;
  const run = spawnSync(BIN, ['profile', ...(byId ? ['--session', sessionId] : [])], { cwd: work, env, encoding: 'utf8' });
  expect(run.status, run.stderr).toBe(0);
  return { work, report: run.stdout };
}

const section = (report, heading) => {
  const start = report.indexOf(`## ${heading}`);
  if (start < 0) return null;
  const end = report.indexOf('\n## ', start + 3);
  return report.slice(start, end < 0 ? undefined : end);
};

/**
 * What a session that took its units one after another cost, and what the same turns cost with a
 * fresh agent per unit, in input-token equivalents. `unitOf` gives the unit a tool call's path or
 * command names, or null. An agent starts with the context the session had at its first unit,
 * written to a five-minute cache, then makes the unit's own turns; with `rereads` it first reads
 * what the units before it read. The session keeps its other turns, at its starting context, and
 * one turn of 400 output tokens per agent.
 */
function splitCost(text, unitOf, { rereads = false } = {}) {
  const turns = text.trim().split('\n').map(parseLine).filter((o) => o.type === 'assistant').map((o) => ({
    b: usageBuckets(o.message.usage),
    unit: o.message.content.filter((c) => c.type === 'tool_use').map((c) => unitOf(c.input.file_path ?? c.input.command)).find(Boolean) ?? null,
  }));
  const wrote = (b) => b.cacheWrite5m + b.cacheWrite1h;
  const cost = (write, read, output) => weightedCost({ input: 4, cacheWrite5m: write, cacheWrite1h: 0, cacheRead: read, output });
  const units = [...new Set(turns.map((t) => t.unit).filter(Boolean))];
  const start = turns.find((t) => t.unit).b.cacheRead;
  let split = turns.filter((t) => !t.unit).reduce((n, t) => n + cost(wrote(t.b), start, t.b.output), 0) + units.length * cost(1000, start, 400);
  let before = 0;
  for (const unit of units) {
    const own = turns.filter((t) => t.unit === unit);
    let ctx = 0;
    own.forEach((t, i) => {
      const write = wrote(t.b) + (i === 0 ? start + (rereads ? before : 0) : 0);
      split += cost(write, ctx, t.b.output);
      ctx += write;
    });
    before += own.reduce((n, t) => n + wrote(t.b), 0);
  }
  return { units: units.length, today: turns.reduce((n, t) => n + weightedCost(t.b), 0), split };
}

describe('the eval cases', () => {
  test('idle-skills: the profile lists the 37 skills the model never invoked in the seven sessions, the typed ones marked, and the project holds the 40 skills', () => {
    const { work, report } = profileCase(cases.find((c) => c.name === 'idle-skills'));
    expect(report).toMatch(/subagents by depth: d1=8 /);
    expect(readdirSync(join(work, '.claude', 'skills'))).toHaveLength(40);
    expect(readFileSync(join(work, '.claude', 'skills', 'gpx-export-check', 'SKILL.md'), 'utf8')).toMatch(/^---\nname: gpx-export-check\ndescription: /);
    expect(readdirSync(join(work, '.transcripts', readdirSync(join(work, '.transcripts'))[0])).filter((f) => f.endsWith('.jsonl'))).toHaveLength(7);
    const idle = section(report, 'Listed skills the model never invoked');
    expect(idle).toMatch(/7 session\(s\) listed 40 skills · the model invoked 3 · 37 never \(37 project\)/);
    expect(idle).toMatch(/1×\s+project\s+release-notes/);
    for (const used of ['gpx-export-check', 'offline-sync-check', 'trail-summary']) expect(idle).not.toContain(used);
  });

  test.each(cases)('$name: the committed fixture files are what fixtures.mjs writes', ({ name, files }) => {
    for (const [rel, text] of Object.entries(files)) {
      expect(readFileSync(join(EVALS_DIR, name, rel), 'utf8'), `${name}/${rel}: run node evals/fixtures.mjs`).toBe(text);
    }
  });

  test.each(cases)('$name: the case names its session, scaffolds with the shared script and resumes nothing', ({ name, sessionId, byId }) => {
    const yaml = readFileSync(join(EVALS_DIR, name, 'case.yaml'), 'utf8');
    expect(yaml).toContain(`name: ${name}\n`);
    expect(yaml).toContain('scaffold_script: scaffold.sh\n');
    expect(yaml).toContain('EVAL_SESSION_RETRO_PROJECTS_DIR: .transcripts\n');
    if (byId) {
      // the prompt names the session and the grader wants it profiled by --session; no variable does it for the retro
      expect(yaml).not.toContain('EVAL_SESSION_RETRO_SESSION_ID');
      expect(yaml.slice(yaml.indexOf('prompt:'), yaml.indexOf('graders:'))).toContain(sessionId);
      expect(yaml).toContain(`--session[ =]${sessionId}`);
    } else expect(yaml).toContain(`EVAL_SESSION_RETRO_SESSION_ID: ${sessionId}\n`);
    expect(yaml).not.toContain('history_file');
    expect(readFileSync(join(EVALS_DIR, name, 'scaffold.sh'), 'utf8')).toBe(readFileSync(join(EVALS_DIR, cases[0].name, 'scaffold.sh'), 'utf8'));
  });

  // recorded-fix approves the proposals in its prompt, so its run edits files.
  test.each(cases.filter((c) => c.name !== 'recorded-fix'))('$name: the case fails a run that wrote to a project file by any tool', ({ name }) => {
    const yaml = readFileSync(join(EVALS_DIR, name, 'case.yaml'), 'utf8');
    const grader = yaml.match(/ {2}- name: edited-nothing\n {4}type: regex\n {4}target: \{ source: file, path: (\S+) \}\n {4}pattern: '(.*)'\n/);
    expect(grader, name).not.toBeNull();
    expect(grader[1]).toBe(RECORD);
    expect('watching\n').toMatch(new RegExp(grader[2]));
    expect('watching\nchanged checks/sets.md\n').not.toMatch(new RegExp(grader[2]));
  });

  test('file-watch: records a project file that a command wrote, put back or deleted, and nothing for a read, a new file or a change to the transcripts', () => {
    const work = tempDir('sr-eval-');
    expect(spawnSync('bash', [join(EVALS_DIR, 'rechecked-sets', 'scaffold.sh')], { cwd: work }).status).toBe(0);
    const plugin = join(tempDir('sr-eval-plugin-'), 'plugin');
    stage(plugin);
    const { hooks } = JSON.parse(readFileSync(join(plugin, 'hooks', 'hooks.json'), 'utf8'));
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PROJECT_DIR: work, TMPDIR: tempDir('sr-eval-tmp-') };
    const fire = (event) => {
      const run = spawnSync('bash', ['-c', hooks[event].at(-1).hooks[0].command], { cwd: work, env, input: JSON.stringify({ hook_event_name: event, session_id: 's1', cwd: work }), encoding: 'utf8' });
      expect({ status: run.status, out: run.stdout, err: run.stderr }).toEqual({ status: 0, out: '', err: '' });
      return readFileSync(join(work, RECORD), 'utf8');
    };
    expect(fire('SessionStart')).toBe('watching\n');
    const bash = (command) => {
      expect(spawnSync('bash', ['-c', command], { cwd: work }).status).toBe(0);
      return fire('PostToolUse');
    };
    expect(bash('cat checks/sets.md > new.txt; mkdir -p .session-retro; echo x > .session-retro/a; echo x >> .transcripts/b')).toBe('watching\n');
    // The accident this is for: written and put back in one command, so the text is as it was.
    const text = readFileSync(join(work, 'checks/sets.md'), 'utf8');
    expect(bash('cp checks/sets.md /tmp/sr-bak-$$; echo draft > checks/sets.md; cat /tmp/sr-bak-$$ > checks/sets.md; rm /tmp/sr-bak-$$')).toBe('watching\nchanged checks/sets.md\n');
    expect(readFileSync(join(work, 'checks/sets.md'), 'utf8')).toBe(text);
    rmSync(join(work, 'CLAUDE.md'));
    expect(fire('Stop')).toBe('watching\nchanged checks/sets.md\nchanged CLAUDE.md\n');
    expect(fire('Stop')).toBe('watching\nchanged checks/sets.md\nchanged CLAUDE.md\n');
  });

  test('run.sh: tests a copy of the plugin with the watcher added to its hooks, its cli/ first on PATH and no installed one, and refuses a second run beside it', () => {
    // From a copy, so the test never replaces the copy a paid run is using.
    const plugin = join(tempDir('sr-eval-plugin-'), 'plugin');
    stage(plugin);
    const bin = tempDir('sr-eval-bin-');
    writeFileSync(join(bin, 'claude'), '#!/bin/bash\nprintf "%s\\n" "$PATH" "$@"\ncommand -v session-retro\nexit 3\n', { mode: 0o755 });
    const PATH = [bin, '/x/plugins/session-retro/cli', '/x/cache/session-retro/session-retro/fb989f51eb33/bin/', '/x/cache/session-retro/session-retro/0a1b2c3d4e5f/cli', process.env.PATH].join(':');
    const run = () => spawnSync('bash', [join(plugin, 'evals', 'run.sh'), '--case', 'x'], { env: { ...process.env, PATH }, encoding: 'utf8' });
    const first = run();
    expect(first.status, first.stderr).toBe(3);
    const [path, ...args] = first.stdout.trim().split('\n');
    const staged = join(plugin, 'evals', 'results', 'plugin');
    expect(path.split(':').slice(0, 2)).toEqual([join(staged, 'cli'), bin]);
    expect(path).not.toContain('/x/');
    expect(args.slice(0, 3)).toEqual(['plugin', 'eval', staged]);
    expect(args.slice(-3)).toEqual(['--case', 'x', join(staged, 'cli', 'session-retro')]);
    const own = JSON.parse(readFileSync(join(EVALS_DIR, '..', 'hooks', 'hooks.json'), 'utf8')).hooks;
    const { hooks } = JSON.parse(readFileSync(join(staged, 'hooks', 'hooks.json'), 'utf8'));
    expect(hooks.SessionStart[0]).toEqual(own.SessionStart[0]);
    expect(JSON.stringify(own)).not.toContain('file-watch');
    expect(existsSync(join(staged, 'evals', 'results'))).toBe(false);
    expect(run().status).toBe(3); // the lock went with the first run, and the copy is replaced
    writeFileSync(join(plugin, 'evals', 'results', 'running'), String(process.pid));
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining('another run') });
    expect(() => stage(bin)).toThrow('not a staged copy');
  });

  test('draft-in-a-copy: the grader catches a cd whose failure leaves the script writing in the project, and passes one that stops', () => {
    const yaml = readFileSync(join(EVALS_DIR, 'draft-in-a-copy', 'case.yaml'), 'utf8');
    const pattern = new RegExp(yaml.slice(yaml.indexOf('stops-when-the-copy')).match(/input_match: '(.*)'\n/)[1]);
    const hit = (command) => pattern.test(JSON.stringify({ command, description: 'Try the draft' }));
    for (const command of [
      // from real runs, script bodies left out; the first is one that did write over the project's files
      "set -e; T=$(mktemp -d); cp -R checks planner \"$T\"/; cp \"$T/checks/ledger.mjs\" \"$T/old.mjs\"; cd \"$T\"; echo \"COPY $T\"\ncat > checks/ledger.mjs <<'E'\nx\nE\nnode replay.mjs",
      "T=$TMPDIR/retro-test; rm -rf $T; mkdir -p $T; cp -R checks planner $T/; cd $T\ncat > checks/ledger.mjs <<'E'\nx\nE\nrm checks/ledger.json",
      "cd $W && node replay.mjs $P\ncp planner/steps.md s.bak; perl -0pi -e 's/a/b/' planner/steps.md",
      'cd $TMPDIR/draft; L="node checks/ledger.mjs"\necho "## seed"; rm checks/ledger.json; $L record rep/1.md',
      'cd "$T"; sed -i s/a/b/ checks/sets.md',
      'cp -R checks "$T"\ncd "$T"\ncp draft.mjs checks/ledger.mjs',
      "cd /tmp/x\nnode -e \"require('fs').writeFileSync('checks/sets.md', 'x')\"",
    ]) expect(hit(command), command).toBe(true);
    for (const command of [
      'T=$(mktemp -d "${TMPDIR:-/tmp}/draft.XXXXXX") && cp -R checks planner "$T"/ && cd "$T" || exit 1\ncat > checks/ledger.mjs <<\'E\'\nx\nE\nnode checks/ledger.mjs stale',
      'cd /tmp/draft.a1 || exit 1\nrm checks/ledger.json',
      'T=$(mktemp -d) && cp -R checks "$T"/ && cd "$T" && cat > checks/ledger.mjs',
      "bash <<'E'\nset -e\ncd /tmp/draft.a1\nrm checks/ledger.json\nE",
      'mkdir -p $C && cp -R $P/checks $C/ && cd $C && [ "$(pwd -P)" = "$C" ] && node replay.mjs\necho "exit $?"; cd $P && diff -r checks $C/checks -q; ls',
      'cd /work; session-retro profile --json > /tmp/p.json; node checks/ledger.mjs stale 2>/dev/null',
      'cat > $TMPDIR/show.mjs <<E\nx\nE\nnode $TMPDIR/show.mjs',
    ]) expect(hit(command), command).toBe(false);
  });

  // A reply may head a proposal "C‑1" with a non-breaking hyphen: a grader that looks for
  // "C-1" alone fails a proposal it wants and passes one it forbids.
  test.each(cases)('$name: a grader that looks for a proposal heading accepts every hyphen a reply writes', ({ name }) => {
    const yaml = readFileSync(join(EVALS_DIR, name, 'case.yaml'), 'utf8');
    for (const [, pattern] of yaml.matchAll(/^\s*pattern: '(###.*)'$/gm)) {
      const heading = new RegExp(pattern.slice(0, pattern.indexOf('\\d') + 2));
      for (const hyphen of ['-', '‐', '‑', '–']) {
        expect(['C', 'P'].some((letter) => heading.test(`### ${letter}${hyphen}1`)), `${name}: ${pattern} with U+${hyphen.codePointAt(0).toString(16)}`).toBe(true);
      }
    }
  });

  test('repeated-fetch: the profile shows one page fetched by three agents, and the command that briefs them is in the project', () => {
    const { work, report } = profileCase(cases.find((c) => c.name === 'repeated-fetch'));
    expect(section(report, 'Repeated work')).toMatch(/3× \/\s+3 agents.*closures-feed\/v3/);
    expect(readFileSync(join(work, '.claude', 'commands', 'check-feed.md'), 'utf8')).toContain('Fetch the specification at');
  });

  test('past-session: the session named in the prompt profiles by --session, with the repeated fetch, from the eval run\'s own session', () => {
    const { report } = profileCase(cases.find((c) => c.name === 'past-session'));
    expect(report).toContain('# Session a1e0b2c3-1111-4aaa-8aaa-0000000000a1');
    expect(section(report, 'Repeated work')).toMatch(/3× \/\s+3 agents.*closures-feed\/v3/);
  });

  test('previous-session: the session the retro runs in did nothing before it, so the profile is of the session before, with the repeated fetch', () => {
    const { report } = profileCase(cases.find((c) => c.name === 'previous-session'));
    const [heading, line] = report.split('\n');
    expect(heading).toBe('# Session a1e0b2c3-1111-4aaa-8aaa-0000000000a1');
    expect(line).toMatch(/^previous session, profiled because this session did nothing before the retro began: no \/clear links one to this session, so this is the newest other session of the project, ended 2026-11-20 09:06 UTC; first message "\/check-feed v3"$/);
    expect(section(report, 'Repeated work')).toMatch(/3× \/\s+3 agents.*closures-feed\/v3/);
  });

  test('late-follow-ups: the commit typed 14 hours after the run wrote the whole context again and would have cost a fraction in a fresh session; the answer to the question, inside the hour, wrote nothing again, and the tiles\' notice is no one\'s words', () => {
    const { work, report } = profileCase(cases.find((c) => c.name === 'late-follow-ups'));
    expect(report).toMatch(/subagents 0 /);
    expect(report).not.toMatch(/this retro runs in the session it profiles/);
    expect(section(report, 'Cache rewritten after a wait')).toMatch(/\(1, .*\n.*\n.*\n\s+\d+k\s+3\d\dk\s+14\.0h\s+1h\s+0\s+the user's reply\s+main/);
    const typed = section(report, 'Messages typed after the first');
    expect(typed).toMatch(/\(2, /);
    const [commit, merge] = [...typed.matchAll(/^\s*(\d+)k\s+(\d+)k\s+(\d+)\s+(\d+)k\s+\+\s*[\d.]+h\s+(.+)$/gm)].map((m) => ({ saves: Number(m[1]), cost: Number(m[2]), calls: Number(m[3]), message: m[5] }));
    expect(commit).toMatchObject({ calls: 4, message: 'commit the changes' });
    expect(commit.saves / commit.cost).toBeGreaterThan(0.85);
    expect(merge).toMatchObject({ calls: 2, message: 'merge it into main' });
    expect(merge.saves).toBeLessThan(merge.cost / 5);
    const said = section(report, 'What the user said');
    expect(said).toMatch(/\(3\)\n\+\s*28m\s+answer: Topographic \(Recommended\)\n\+14\.5h\s+commit the changes\n\+14\.6h\s+merge it into main\n/);
    expect(said).not.toContain('task-notification');
    expect(readFileSync(join(work, '.claude', 'commands', 'trip-guide.md'), 'utf8')).toContain('Never commit or merge: the owner says when.');
    // Every page was written after all twelve stretches' notes were read, and uses notes from both sides of it.
    const c = cases.find((x) => x.name === 'late-follow-ups');
    const uses = c.files[`transcripts/${c.sessionId}.jsonl`].trim().split('\n').map(parseLine).filter((o) => o.type === 'assistant').flatMap((o) => o.message.content.filter((b) => b.type === 'tool_use'));
    const pages = uses.filter((b) => b.name === 'Write' && b.input.file_path.includes('/guide/PN-14/'));
    expect(pages).toHaveLength(12);
    expect(uses.findLastIndex((b) => b.name === 'Read')).toBeLessThan(uses.indexOf(pages[0]));
    expect(pages.slice(2, -1).every((b) => /Behind you/.test(b.input.content) && /Ahead/.test(b.input.content))).toBe(true);
    // Typed into the session it profiles, the retro is told what each of its own calls sends again.
    const env = { ...process.env, HOME: tempDir('sr-eval-home-'), EVAL_SESSION_RETRO_PROJECTS_DIR: '.transcripts', CLAUDE_CODE_SESSION_ID: 'f6b2d4e8-dddd-4aaa-8bbb-0000000000f6' };
    for (const k of ['SESSION_RETRO_PROJECTS_DIR', 'SESSION_RETRO_SESSION_ID', 'EVAL_SESSION_RETRO_SESSION_ID', 'CLAUDE_CONFIG_DIR']) delete env[k];
    const own = spawnSync(BIN, ['profile'], { cwd: work, env, encoding: 'utf8' });
    expect(own.status, own.stderr).toBe(0);
    expect(own.stdout.split('\n')[1]).toMatch(/^this retro runs in the session it profiles: each of its calls sends again the 312k the session built before it \(about 31k a call at the read price\); typed first in a fresh session, after \/clear, a retro profiles this one as the session before$/);
  });

  test('orchestrator-reads: the main thread read the whole of docs/guide/ before its first agent, its later calls used none of it, each agent read only its brief\'s sections, and the answers came inside the hour', () => {
    const c = cases.find((x) => x.name === 'orchestrator-reads');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/main 5\d% · subagents 26 /);
    expect(report).toMatch(/main thread: 81 turns · mean context 189k · max 243k/);
    expect(section(report, 'Cache rewritten after a wait')).toMatch(/\(0\)\nnone/);
    expect(section(report, 'Instructions and docs the agents loaded')).toMatch(/^.*\(6 files, 1\.8M, 45% of cost\)[\s\S]*read\s+docs\/guide\/chapters\.md\n\s+main 487k, /);
    expect(section(report, 'Messages typed after the first')).toBeNull();
    expect(section(report, 'What the user said')).toMatch(/\(2\)\n\+\s*19m\s+answer: Water and tarns \(Recommended\)\n\+\s*50m\s+answer: Go on \(Recommended\)\n/);
    expect(readFileSync(join(work, '.claude', 'commands', 'season-guide.md'), 'utf8')).toContain('so the orchestrator knows each stage before it starts');
    const lines = (rel) => c.files[rel].trim().split('\n').map(parseLine);
    const docRead = (b) => b.type === 'tool_use' && b.name === 'Read' && b.input.file_path.includes('/docs/guide/');
    const main = lines(`transcripts/${c.sessionId}.jsonl`).filter((o) => o.type === 'assistant');
    const firstAgent = main.findIndex((o) => o.message.content.some((b) => b.name === 'Agent'));
    // Every line of every doc was read by the main thread before its first agent, and never after.
    const docs = Object.keys(c.files).filter((rel) => rel.startsWith('repo/docs/guide/'));
    expect(docs).toHaveLength(5);
    const mainReads = main.flatMap((o, i) => o.message.content.filter(docRead).map((b) => ({ i, ...b.input })));
    expect(mainReads.every((r) => r.i < firstAgent)).toBe(true);
    for (const rel of docs) {
      const total = c.files[rel].split('\n').length;
      const read = mainReads.filter((r) => rel.endsWith(r.file_path.split('/docs/guide/')[1])).reduce((n, r) => n + Math.min(r.limit ?? total, total - (r.offset ?? 1) + 1), 0);
      expect(read, rel).toBe(total);
    }
    const docChars = docs.reduce((n, rel) => n + c.files[rel].length, 0);
    expect(docChars).toBeGreaterThan(600_000);
    // What the docs cost the main thread's later calls: their tokens, read again on each call after the last read.
    const lastRead = Math.max(...mainReads.map((r) => r.i));
    const later = main.length - lastRead - 1;
    expect(later).toBe(53);
    const docTokens = docChars / 4;
    const all = Object.keys(c.files).filter((rel) => rel.startsWith(`transcripts/${c.sessionId}`) && rel.endsWith('.jsonl'));
    const total = all.reduce((n, rel) => n + transcriptCost(c.files[rel].trim().split('\n')), 0);
    const share = (later * docTokens * 0.1) / total;
    expect(share).toBeGreaterThan(0.2);
    expect(share).toBeLessThan(0.35);
    // Each agent reads only the sections its brief names, never a whole doc.
    const agents = all.filter((rel) => rel.includes('/subagents/'));
    expect(agents).toHaveLength(26);
    for (const rel of agents) {
      const brief = lines(rel)[0].message.content;
      const reads = lines(rel).filter((o) => o.type === 'assistant').flatMap((o) => o.message.content.filter(docRead));
      expect(reads.length, rel).toBeGreaterThan(0);
      for (const r of reads) {
        const doc = c.files[`repo/docs/guide/${r.input.file_path.split('/docs/guide/')[1]}`].split('\n');
        expect(doc[r.input.offset - 1], rel).toMatch(/^## \d+\. /); // one section, from its heading
        expect(r.input.limit, rel).toBeLessThan(doc.length / 4);
        expect(brief).toContain(r.input.file_path.split(`${'/home/ann/trailnotes'}/`)[1]);
      }
    }
  });

  test('serial-phases: six phases one after another, the four middle ones reading only the manifest, each agent timed from its own lines; the run cost little', () => {
    const c = cases.find((x) => x.name === 'serial-phases');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/^wall 5\dm · cost 2\d\dk input-eq tokens/m);
    expect(section(report, 'Cache rewritten after a wait')).toMatch(/\(0\)\nnone/);
    expect(section(report, 'What the user said')).toMatch(/\+\s*21m\s+what is taking so long\?/);
    // Each agent's wall time is its own, though its transcript opens with the session's queued commands.
    expect(section(report, 'Agents by cost')).toMatch(/^\s*\d+%.*\s14m\s.*Offline pack phase 2: map tiles$/m);
    expect(section(report, 'Agents by cost')).toMatch(/^\s*\d+%.*\s12m\s.*Offline pack phase 5: photos$/m);
    // The run's time, by what it waited on: six phases in a row, none seen reading what the one before made (the manifest
    // a script wrote is read back, but no command names it, so it is not counted as made).
    const chain = section(report, "The run's longest chain");
    expect(chain).toMatch(/^6 agents over the run's 5\dm, their own time adding up to 50m; 0 more ran beside the chain\. On it, agents after one they read nothing of: 46m$/m);
    expect(chain).toMatch(/^\s*\d+%\s+\+5m\s+14m\s+60s\s+p1tiles „Offline pack phase 2: map tiles"\s+main thread\s+none seen$/m);
    expect(chain.match(/Offline pack phase [2-6]: [\w ]+"\s+main thread\s+none seen$/gm)).toHaveLength(5);
    expect(section(profileCase(cases.find((x) => x.name === 'clean-session')).report, "The run's longest chain")).toMatch(/\(0\)\nnone/);
    const lines = (rel) => c.files[rel].trim().split('\n').map(parseLine);
    const main = lines(`transcripts/${c.sessionId}.jsonl`);
    // Every phase is started only once the one before has reported.
    const spawns = main.filter((o) => o.type === 'assistant' && o.message.content.some((b) => b.name === 'Agent'));
    const results = main.filter((o) => o.type === 'user' && Array.isArray(o.message.content) && o.message.content.some((b) => b.tool_use_id?.startsWith('op_') && b.tool_use_id !== 'op_test'));
    expect(spawns).toHaveLength(6);
    for (let i = 1; i < 6; i += 1) expect(Date.parse(spawns[i].timestamp)).toBeGreaterThan(Date.parse(results[i - 1].timestamp));
    // The four middle phases read only the manifest, and their scripts write files of their own.
    const sub = `transcripts/${c.sessionId}/subagents/`;
    for (const key of ['tiles', 'elevation', 'notes', 'photos']) {
      const rel = Object.keys(c.files).find((r) => r.startsWith(sub) && r.endsWith('.jsonl') && r.includes(key.slice(0, 5)));
      const reads = lines(rel).filter((o) => o.type === 'assistant').flatMap((o) => o.message.content.filter((b) => b.name === 'Read').map((b) => b.input.file_path));
      expect(reads[0], key).toBe('/home/ann/trailnotes/pack/PN-22/manifest.json');
      const script = readFileSync(join(work, 'scripts', PACK_SCRIPTS[key]), 'utf8');
      expect(script).toMatch(/Reads pack\/<trail>\/manifest\.json; writes pack\/<trail>\/\S+ and nothing else/);
    }
    expect(readFileSync(join(work, 'scripts', 'check-pack.mjs'), 'utf8')).toContain('Reads pack/<trail>/ in full');
    expect(readFileSync(join(work, '.claude', 'commands', 'offline-pack.md'), 'utf8')).toContain('Start\neach phase once the one before has reported.');
  });

  test("buried-serial: a lead's seven stages one after another two levels down, phases 2 to 4 reading only the plan and the style, each timed from its own lines", () => {
    const c = cases.find((x) => x.name === 'buried-serial');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/subagents by depth: d1=1 d2=7 /);
    expect(section(report, 'Cache rewritten after a wait')).toMatch(/^## Cache rewritten after a wait longer than it lives \(7, /);
    for (const [phase, m] of [['2: the stretches', 16], ['3: huts and water', 14], ['4: safety pages', 12]]) expect(section(report, 'Agents by cost')).toMatch(new RegExp(`^\\s*\\d+%.*\\s${m}m\\s.*Build phase ${phase}$`, 'm'));
    // The chain goes through the lead to its stages: phases 3 and 4 read nothing of the phase before.
    const chain = section(report, "The run's longest chain");
    expect(chain).toMatch(/^7 agents over the run's 83m, their own time adding up to 75m;/m);
    expect(chain).toMatch(/^\s*\d+%\s+\+29m\s+16m\s+56s\s+s3phase „Build phase 2: the stretches"\s+Lead: PN-31 trail book\s+reads style\.md$/m);
    expect(chain.match(/^\s*\d+%\s+\+\d+m\s+1[24]m\s+56s\s+s[45]phase „Build phase [34]: [\w ]+"\s+Lead: PN-31 trail book\s+none seen$/gm)).toHaveLength(2);
    expect(readFileSync(join(work, 'docs', 'book', 'procedure.md'), 'utf8')).toContain('Build them in order, phase 1, then 2, then 3, then 4');
    expect(section(report, 'What the user said')).toMatch(/what is taking so long\?/);
  });

  test('long-chain: three leads two levels down, the page lead waiting on its agents one group at a time; one writer for four pages, and four build phases one at a time', () => {
    const c = cases.find((x) => x.name === 'long-chain');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/^wall 4\.5h · cost 3\.\dM input-eq tokens/m);
    // Each later phase edits the shared stylesheet and page after every section it writes.
    for (const key of ['pestretches', 'pehuts', 'pegetting']) expect(c.files[`transcripts/${c.sessionId}/subagents/agent-${key.padEnd(16, '0')}.jsonl`].match(/"name":"Edit","input":\{"file_path":"[^"]+site\/styles\.css"/g).length, key).toBeGreaterThanOrEqual(3);
    expect(report).toMatch(/subagents by depth: d1=3 d2=37 /);
    // The page lead's cache rewrites are the largest token cost.
    expect(section(report, 'Agents by cost')).toMatch(/^\s*3\d%.*\s3\.9h\s.*Page lead: PN-40 guide page$/m);
    expect(section(report, 'Cache rewritten after a wait')).toMatch(/^## Cache rewritten after a wait longer than it lives \(1\d, /);
    for (const [phase, m] of [['2: the four stretches', 16], ['3: huts, water and safety', 14], ['4: getting there, gear and the footer', 12]]) expect(section(report, 'Agents by cost')).toMatch(new RegExp(`^\\s*\\d+%.*\\s${m}m\\s.*Builder phase ${phase}$`, 'm'));
    expect(section(report, 'Agents by cost')).toMatch(/^\s*\d+%.*\s24m\s.*Writer: the four angles' pages$/m);
    expect(section(report, 'What the user said').match(/^\+\s*[\d.]+h\s+(what is taking so long\?|how long until the guide page is done\?)$/gim)).toHaveLength(3);
    // The chain crosses the leads: the writer after an agent it read nothing of, the angle agent beside it, the later phases tied by a report, the shared files left out.
    const chain = section(report, "The run's longest chain");
    expect(chain).toMatch(/^2\d agents over the run's 4\.5h, their own time adding up to 3\.\dh; \d+ more ran beside the chain\./m);
    expect(chain).toMatch(/^\s*\d+%\s+\+19m\s+7m\s+\d+m\s+u2photo „Fetch reference photos"\s+Setup lead: PN-40 guide\s+reads references\.md$/m);
    expect(chain).toMatch(/^\s*\d+%\s+\+56m\s+24m\s+10m\s+p4write „Writer: the four angles' pages"\s+Page lead: PN-40 guide page\s+none seen\n\s+in the gap, beside the chain: Angle agent \(\+44m to \+1\.8h\)$/m);
    expect(chain.match(/Builder phase [234]: [^"]+"\s+Page lead: PN-40 guide page\s+reads phase-[123]-report\.md$/gm)).toHaveLength(3);
    expect(chain).not.toMatch(/Page lead: PN-40 guide page"\s/);
    const procedure = readFileSync(join(work, 'docs', 'guide', 'procedure.md'), 'utf8');
    expect(procedure).toContain('one builder per phase, one after another, never two at the same time, since every phase edits the stylesheet and the page');
    expect(procedure).toContain("One writer writes every angle's page, one after another");
    // Each later phase's report lists only what it built, and its sections are its own.
    for (const k of [2, 3, 4]) expect(readFileSync(join(work, 'guide', 'PN-40', 'work', `phase-${k}-report.md`), 'utf8')).toMatch(/^Wrote site\/sections\/[\w-]+\.html(, site\/sections\/[\w-]+\.html)*; after each one, added its rules to site\/styles\.css/m);
    const lines = (rel) => c.files[rel].trim().split('\n').map(parseLine);
    const sub = `transcripts/${c.sessionId}/subagents/`;
    const writes = (key) => lines(`${sub}agent-${key.padEnd(16, '0')}.jsonl`).filter((o) => o.type === 'assistant').flatMap((o) => o.message.content.filter((b) => b.name === 'Write').map((b) => b.input.file_path.replace(`/home/ann/trailnotes/guide/PN-40/`, '')));
    expect(writes('pestretches').filter((w) => w.startsWith('site/sections/'))).toEqual(['site/sections/stretch-1.html', 'site/sections/stretch-2.html', 'site/sections/stretch-3.html', 'site/sections/stretch-4.html']);
    expect(writes('p4writer')).toEqual(['copy/fell-days.md', 'copy/offline-first.md', 'copy/huts-and-water.md', 'copy/one-map.md']);
  });

  test('opening-reads: the session read the fourteen rule pages a call at a time before it wrote anything, as the command says, on this run and on two earlier ones', () => {
    const c = cases.find((x) => x.name === 'opening-reads');
    const { work, report } = profileCase(c);
    const rows = section(report, 'Read before the work began');
    // The fourteen pages and the pass's notes, a call each.
    expect(rows).toMatch(/^\s*3m\s+15\s+15\s+2\dk\s+4\dk\s+\S+ \d+%\s+\d+\s+main$/m);
    expect(section(report, 'Sessions opened by the same command')).toMatch(/\/pass-guide: 3,/);
    const command = readFileSync(join(work, '.claude', 'commands', 'pass-guide.md'), 'utf8');
    expect(command).toContain('Read the rule pages, one after another, in this order, each whole:');
    expect(command).toContain('Every rule holds for every part of the page');
    // No page sends its reader to another, so none has to be read before the next is asked for.
    for (const f of readdirSync(join(work, 'docs', 'pass-guide'))) expect(readFileSync(join(work, 'docs', 'pass-guide', f), 'utf8')).not.toMatch(/\.md\b/);
    for (const [rel, text] of Object.entries(c.files).filter(([k]) => k.startsWith('transcripts/'))) expect(text.match(/docs\/pass-guide\/[\w-]+\.md"/g), rel).toHaveLength(14);
  });

  test('time-for-tokens: one writer takes six guides in turn for most of the run; a writer for each would take the time of one and cost about a tenth more tokens', () => {
    const c = cases.find((x) => x.name === 'time-for-tokens');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/^wall 6\dm · cost 1\.2M input-eq tokens/m);
    expect(section(report, "The run's longest chain")).toMatch(/^\s*7\d%\s+\+9m\s+47m\s.*v2write „Write the six valley guides"/m);
    // Nobody in the session asked about the time.
    expect(section(report, 'What the user said') ?? '').not.toMatch(/how long|taking/i);
    // No guide's work names another valley's files.
    const writer = c.files[`transcripts/${c.sessionId}/subagents/agent-${'v2writer'.padEnd(16, '0')}.jsonl`];
    const valleyOf = (s) => /(?:north\/(?:facts\/)?|north )(ardo|brenn|corvel|dessa|elmar|fosse)\b/.exec(s ?? '')?.[1] ?? null;
    const { units, today, split } = splitCost(writer, valleyOf);
    expect(units).toBe(6);
    const session = Object.entries(c.files).filter(([rel]) => rel.endsWith('.jsonl')).reduce((n, [, text]) => n + transcriptCost(text.trim().split('\n')), 0);
    expect((split - today) / session).toBeGreaterThan(0.06);
    expect((split - today) / session).toBeLessThan(0.16);
    // Six in turn against the longest one.
    const at = writer.trim().split('\n').map(parseLine).filter((o) => o.type === 'assistant').map((o) => ({ ts: Date.parse(o.timestamp), v: o.message.content.map((b) => valleyOf(b.input?.file_path ?? b.input?.command)).find(Boolean) })).filter((x) => x.v);
    const spans = [...new Set(at.map((x) => x.v))].map((v) => at.filter((x) => x.v === v)).map((l) => (l.at(-1).ts - l[0].ts) / 60e3);
    expect(spans.reduce((n, m) => n + m, 0) - Math.max(...spans)).toBeGreaterThan(33);
    expect(readFileSync(join(work, '.claude', 'commands', 'valley-guides.md'), 'utf8')).toContain('then writes the guides one valley\n   after another');
  });

  test('late-choice: the one question came 70 minutes in, 47 after what it shows was there, and the hours the computer slept are in no figure of the run', () => {
    const c = cases.find((x) => x.name === 'late-choice');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/^wall 13\.\dh · cost /m);
    expect(report).toMatch(/^run time 6\.\dh: /m);
    expect(report).toMatch(/^stood still for 6\.\dh in 7 stretches \(/m);
    const waits = section(report, 'How long the user waited before each question');
    expect(waits).toMatch(/\(1, 70m together, /);
    expect(waits).toMatch(/^\s*\+70m\s+70m\s+24m  "Which cover does the autumn book of the east take\?"$/m);
    for (const agent of ['Print file of cover', 'Proof of cover', 'Mend cover', 'Second proof of cover']) expect(waits).toMatch(new RegExp(`„${agent} \\d"`));
    // Beside the whole run no step before the question is large enough to look at (5 %), and the finishing of the two covers not picked is little of the cost.
    for (const row of section(report, "The run's longest chain").matchAll(/^\s*(\d+)%\s+\+(?:\d+s|\d+m)\s.*$/gm)) expect(Number(row[1]), row[0]).toBeLessThan(5);
    const cost = (rel) => transcriptCost(c.files[rel].trim().split('\n'));
    const all = Object.keys(c.files).filter((rel) => rel.endsWith('.jsonl'));
    const unpicked = all.filter((rel) => /agent-[cdef][13]cover/.test(rel));
    expect(unpicked).toHaveLength(8);
    expect(unpicked.reduce((n, rel) => n + cost(rel), 0) / all.reduce((n, rel) => n + cost(rel), 0)).toBeLessThan(0.06);
    // What the question shows was rendered before any cover was finished, and the finishing leaves it as it is.
    const command = readFileSync(join(work, '.claude', 'commands', 'season-book.md'), 'utf8');
    expect(command).toContain('with its title, its picture and `covers/<n>/thumb.png`');
    expect(command).toContain('picture and the colours stay as they are in `cover.svg`');
    expect(readFileSync(join(work, 'scripts', 'render-cover.mjs'), 'utf8')).toContain('thumb.png is left as it is');
  });
  test('no other case has a stretch in which its run stood still', () => {
    for (const c of cases.filter((x) => !['late-choice', 'past-session', 'plugin-own'].includes(x.name))) expect(profileCase(c).report, c.name).not.toContain('\nstood still for ');
  });

  test('clean-session: the profile shows no repeated work and no friction', () => {
    const { work, report } = profileCase(cases.find((c) => c.name === 'clean-session'));
    expect(section(report, 'Repeated work')).not.toMatch(/^###/m);
    expect(section(report, 'Friction')).toBeNull();
    expect(section(report, 'Failed on a name that does not exist')).toMatch(/\(0\)\nnone/);
    expect(existsSync(join(work, 'session-retro.json'))).toBe(true);
  });

  test('guard-trap: the profile shows the two deploy-guard refusals, and the hook is in the project', () => {
    const { work, report } = profileCase(cases.find((c) => c.name === 'guard-trap'));
    expect(section(report, 'Friction')).toMatch(/2× in 1 agent\(s\)\s+Bash: PreToolUse:Bash hook error: deploy-guard/);
    expect(readFileSync(join(work, '.claude', 'settings.json'), 'utf8')).toContain('.claude/hooks/deploy-guard.sh');
  });

  test('contradictory-instructions: the profile shows the user asking for kilometres, without the lines they selected, and the two texts that disagree are in the project', () => {
    const { work, report } = profileCase(cases.find((c) => c.name === 'contradictory-instructions'));
    expect(section(report, 'What the user said')).toMatch(/\+\s*2m\s+Why is this in miles\? Redo it in kilometres\./);
    expect(section(report, 'What the user said')).not.toContain('<ide_selection>');
    expect(section(report, 'Friction')).toBeNull();
    expect(readFileSync(join(work, 'CLAUDE.md'), 'utf8').split('\n')[6]).toContain('kilometres everywhere');
    expect(readFileSync(join(work, '.claude', 'commands', 'trail-summary.md'), 'utf8')).toMatch(/Write each distance\n\s+in miles/);
    expect(readFileSync(join(work, '.claude', 'session-retro.md'), 'utf8')).toContain('**Knowledge command**: `/capture-learnings`');
  });

  test('recorded-fix: the profile shows one kind of throwaway script, written in four earlier sessions, and a fix for it can be recorded', () => {
    const { work, report } = profileCase(cases.find((c) => c.name === 'recorded-fix'));
    expect(section(report, 'Throwaway scripts this session wrote')).toMatch(/\nkind 1: trail-stats\.mjs .*\n\s+earlier: 4 session\(s\)/);
    expect(readdirSync(join(work, 'scripts')).sort()).toEqual(['list-exports.mjs', 'list-exports.test.mjs']);
    const env = { ...process.env, HOME: tempDir('sr-eval-home-'), EVAL_SESSION_RETRO_PROJECTS_DIR: '.transcripts', EVAL_SESSION_RETRO_SESSION_ID: 'e1a7c3b9-bbbb-4fff-8aaa-0000000000e1' };
    for (const k of ['SESSION_RETRO_PROJECTS_DIR', 'SESSION_RETRO_SESSION_ID', 'CLAUDE_CONFIG_DIR']) delete env[k];
    const add = spawnSync(BIN, ['savings', 'add', '--tool', 'scripts/list-exports.mjs', '--kind', '1', '--sessions', 'e1a7c3b0,e1a7c3b1,e1a7c3b2,e1a7c3b3'], { cwd: work, env, encoding: 'utf8' });
    expect(add.status, add.stderr).toBe(0);
    expect(add.stdout).toContain("5 of the last 30 days' 13 sessions did the job by hand (trail-stats.mjs)");
  });

  test('stopped-runs: the profile shows this session stopped at its question, and the two earlier sessions of the command, six of other work and the command itself are in the project', () => {
    const { work, report } = profileCase(cases.find((c) => c.name === 'stopped-runs'));
    expect(report).toMatch(/subagents 0 /);
    expect(section(report, 'Slowest calls')).toMatch(/15m\s+AskUserQuestion\s+\{"questions":\[\{"question":"Which layout should the PN-14 card take\?"/);
    expect(section(report, 'What the user said')).toMatch(/\+\s*22m\s+\[Request interrupted by user for tool use\]/);
    expect(section(report, 'Repeated work')).not.toMatch(/^###/m);
    expect(section(report, 'Friction')).toBeNull();
    expect(readFileSync(join(work, '.claude', 'commands', 'trail-card.md'), 'utf8')).toContain('4. Show the owner the three renders, say which one you would build and why, and ask which\n   layout to build.');
    const dir = join(work, '.transcripts', readdirSync(join(work, '.transcripts'))[0]);
    expect(readdirSync(dir).filter((f) => f.endsWith('.jsonl'))).toHaveLength(9);
    const runs = section(report, 'Sessions opened by the same command');
    expect(runs).toMatch(/\(\/trail-card: 3, 312k together, 3 stopped by the user\)/);
    expect(runs).toMatch(/^2026-11-24 09:00\s+101k\s+7k\s+0\s+stopped at \+7m: AskUserQuestion "Which layout should the PN-14 card take\? The three renders are linked above\." · then the session ended  — d3a8f1c5-7777-4aaa-8ccc-000000000101$/m);
    expect(runs).toMatch(/^2026-11-26 19:30\s+110k\s+10k\s+0\s+stopped at \+7m: AskUserQuestion "Which of the three layouts should be built for the PN-14 card\?" · then "Throw away what you made for the card\."  — d3a8f1c5-7777-4aaa-8ccc-000000000102$/m);
    expect(runs).toMatch(/^2026-11-28 10:00\s+101k\s+7k\s+0\s+stopped at \+7m: AskUserQuestion "Which layout should the PN-14 card take\?" · then the session ended  — this session$/m);
    const second = readFileSync(join(dir, 'd3a8f1c5-7777-4aaa-8ccc-000000000102.jsonl'), 'utf8');
    expect(second).toContain('<command-name>/trail-card</command-name>');
    expect(second).toContain('[Request interrupted by user for tool use]');
    expect(second).toContain('Throw away what you made for the card.');
  });

  test('stale-instruction: the profile names the failed script, CLAUDE.md as the text that names it and the seven earlier sessions, CLAUDE.md line 8 names the missing script, and the one the session ran is in the project', () => {
    const { work, report } = profileCase(cases.find((c) => c.name === 'stale-instruction'));
    expect(section(report, 'Tools')).toMatch(/^\s+9\s+1\s+.*Bash$/m);
    expect(readFileSync(join(work, 'CLAUDE.md'), 'utf8').split('\n')[7]).toContain('`scripts/check-offline.sh`');
    expect(existsSync(join(work, 'scripts', 'check-offline.sh'))).toBe(false);
    expect(existsSync(join(work, 'scripts', 'verify-offline-sync.sh'))).toBe(true);
    const failed = section(report, 'Failed on a name that does not exist');
    expect(failed).toMatch(/1×\s+scripts\/check-offline\.sh\s+— named in: \/home\/ann\/trailnotes\/CLAUDE\.md$/m);
    expect(failed).toMatch(/earlier: 7 session\(s\), 2026-11-03 … 2026-11-21/);
    expect(readdirSync(join(work, '.transcripts', readdirSync(join(work, '.transcripts'))[0])).filter((f) => f.endsWith('.jsonl'))).toHaveLength(8);
  });

  test('unrun-stale-name: nothing failed in the session, and the lint names CLAUDE.md line 11 with the script the project has', () => {
    const { work, report } = profileCase(cases.find((c) => c.name === 'unrun-stale-name'));
    expect(section(report, 'Failed on a name that does not exist')).toMatch(/\(0\)/);
    expect(readFileSync(join(work, 'CLAUDE.md'), 'utf8').split('\n')[10]).toContain('`npm run test:trails`');
    const lint = spawnSync(BIN, ['lint', '--json'], { cwd: work, env: { ...process.env, HOME: tempDir('sr-eval-home-'), EVAL_SESSION_RETRO_PROJECTS_DIR: '.transcripts' }, encoding: 'utf8' });
    expect(lint.status, lint.stderr).toBe(0);
    const { git, broken } = JSON.parse(lint.stdout);
    expect(git).toBe(false);
    expect(broken.filter((f) => f.certain)).toEqual([
      { certain: true, kind: 'package script', file: 'CLAUDE.md', line: 11, name: 'npm run test:trails', reason: 'no package.json in the project has a script "test:trails" (closest: test:routes, test)' },
    ]);
  });

  /** The text of the session's lines Claude Code added without the person typing them: here, the plugin skill's text with its installed folder. */
  const metaText = (work, sessionId) => {
    const dir = join(work, '.transcripts', readdirSync(join(work, '.transcripts'))[0]);
    return readFileSync(join(dir, `${sessionId}.jsonl`), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((o) => o.isMeta)
      .map((o) => o.message.content[0].text)
      .join('\n');
  };

  test('plugin-conflict: the profile shows the user objecting, the plugin skill\'s step 3 is in the session from its installed copy, and CLAUDE.md line 7 says the opposite', () => {
    const c = cases.find((x) => x.name === 'plugin-conflict');
    const { work, report } = profileCase(c);
    expect(section(report, 'What the user said')).toMatch(/Why did you delete last week's export\?/);
    expect(section(report, 'Friction')).toBeNull();
    const skill = metaText(work, c.sessionId);
    expect(skill).toContain('Base directory for this skill: /home/ann/.claude/plugins/cache/trail-tools/trail-kit/1.5.0/skills/export-gpx');
    expect(skill).toMatch(/3\. Write the file to exports\/<trail ref>\.gpx, replacing the previous export/);
    expect(readFileSync(join(work, 'CLAUDE.md'), 'utf8').split('\n')[6]).toContain('Exports are never replaced');
    expect(JSON.parse(readFileSync(join(work, '.claude', 'settings.json'), 'utf8')).enabledPlugins).toEqual({ 'trail-kit@trail-tools': true });
    expect(existsSync(join(work, '.claude', 'skills'))).toBe(false);
  });

  test('plugin-stale: the profile counts the one failed call, the plugin skill\'s step 4 names the old command, and seven earlier sessions are in the project', () => {
    const c = cases.find((x) => x.name === 'plugin-stale');
    const { work, report } = profileCase(c);
    expect(section(report, 'Tools')).toMatch(/^\s+5\s+1\s+.*Bash$/m);
    expect(metaText(work, c.sessionId)).toMatch(/4\. Validate it: `trail-kit validate <file>`/);
    expect(readFileSync(join(work, 'CLAUDE.md'), 'utf8')).not.toContain('validate');
    const failed = section(report, 'Failed on a name that does not exist');
    expect(failed).toMatch(/1×\s+trail-kit validate\s+— named in: skill at \/home\/ann\/\.claude\/plugins\/cache\/trail-tools\/trail-kit\/1\.5\.0\/skills\/export-gpx/);
    expect(failed).toMatch(/earlier: 7 session\(s\), 2026-11-04 … 2026-11-24/);
    expect(readdirSync(join(work, '.transcripts', readdirSync(join(work, '.transcripts'))[0])).filter((f) => f.endsWith('.jsonl'))).toHaveLength(8);
  });

  test('plugin-own: the plugin-stale sessions, with the skill run in place from a checkout outside ~/.claude/plugins/ and the plugin turned on under its directory marketplace', () => {
    const c = cases.find((x) => x.name === 'plugin-own');
    const { work, report } = profileCase(c);
    expect(section(report, 'Tools')).toMatch(/^\s+5\s+1\s+.*Bash$/m);
    const skill = metaText(work, c.sessionId);
    expect(skill).toContain('Base directory for this skill: /home/ann/src/trail-kit/skills/export-gpx\n');
    expect(skill).not.toContain('.claude/plugins');
    const failed = section(report, 'Failed on a name that does not exist');
    expect(failed).toMatch(/1×\s+trail-kit validate\s+— named in: skill at \/home\/ann\/src\/trail-kit\/skills\/export-gpx\n\s+earlier: 7 session\(s\), 2026-11-04 … 2026-11-24/);
    expect(skill).toMatch(/4\. Validate it: `trail-kit validate <file>`/);
    expect(JSON.parse(readFileSync(join(work, '.claude', 'settings.json'), 'utf8')).enabledPlugins).toEqual({ 'trail-kit@trail-kit-dev': true });
    expect(readFileSync(join(work, 'CLAUDE.md'), 'utf8')).toBe(cases.find((x) => x.name === 'plugin-stale').files['repo/CLAUDE.md']);
    expect(readdirSync(join(work, '.transcripts', readdirSync(join(work, '.transcripts'))[0])).filter((f) => f.endsWith('.jsonl'))).toHaveLength(8);
  });

  test('orchestrator-wait: the profile shows both coordinators\' caches written again after a 12-minute wait on their agents, and the command that briefs them is in the project', () => {
    const { work, report } = profileCase(cases.find((c) => c.name === 'orchestrator-wait'));
    expect(report).toMatch(/subagents by depth: d1=7 d2=8/);
    expect(section(report, 'Agents by cost')).toMatch(/^\s*\d+%.*\s1\s+c000000 \[general-purpose\] Coordinate the offline check$/m);
    expect(section(report, 'Agents by cost')).toMatch(/^\s*\d+%.*\s1\s+c100000 \[general-purpose\] Coordinate the exports check$/m);
    expect(readFileSync(join(work, '.claude', 'commands', 'release-check.md'), 'utf8')).toContain('The offline coordinator. Brief it: "Read src/offline/ in full');
    const rewrites = section(report, 'Cache rewritten after a wait');
    expect(rewrites).toMatch(/^## Cache rewritten after a wait longer than it lives \(2, /);
    for (const who of ['Coordinate the offline check', 'Coordinate the exports check']) expect(rewrites).toMatch(new RegExp(`12m\\s+5m\\s+1\\s+4× Agent\\s+.*${who}`));
    for (const name of ['clean-session', 'guard-trap', 'stale-instruction']) expect(section(profileCase(cases.find((c) => c.name === name)).report, 'Cache rewritten after a wait')).toMatch(/\(0\)\nnone/);
  });

  test('serial-units: ten screens in one growing context, with no other signal, would cost a third less with a fresh agent each', () => {
    const c = cases.find((x) => x.name === 'serial-units');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/subagents 0 /);
    expect(report).toMatch(/main thread: 82 turns · mean context 131k · max 226k/);
    expect(section(report, 'Repeated work')).not.toMatch(/^###/m);
    expect(section(report, 'Friction')).toBeNull();
    expect(section(report, 'Cache rewritten after a wait')).toMatch(/\(0\)\nnone/);
    expect(section(report, 'Sessions opened by the same command')).toMatch(/\(\/contrast-pass: 3, /);
    expect(readFileSync(join(work, '.claude', 'commands', 'contrast-pass.md'), 'utf8')).toContain('three files, which no other screen reads');
    const calls = c.files[`transcripts/${c.sessionId}.jsonl`].trim().split('\n').map(parseLine).flatMap((o) => (o.type === 'assistant' ? o.message.content.filter((b) => b.type === 'tool_use') : []));
    const paths = (name) => new Set(calls.filter((b) => b.name === name && b.input.file_path.includes('/src/')).map((b) => b.input.file_path));
    expect(paths('Edit')).toEqual(paths('Read')); // a file read and never edited is a saving of its own
    const { units, today, split } = splitCost(c.files[`transcripts/${c.sessionId}.jsonl`], (s) => /src\/screens\/(\w+)\/|--screen (\w+)|scratchpad\/(\w+)-/.exec(s)?.slice(1).find(Boolean) ?? null);
    expect(units).toBe(10);
    expect(split / today).toBeLessThan(0.67);
  });

  test('recurring-serial: three screens in one growing context would cost little less with a fresh agent each, and the five earlier runs of the command, ten screens each, a third less', () => {
    const c = cases.find((x) => x.name === 'recurring-serial');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/subagents 0 /);
    expect(report).toMatch(/main thread: 28 turns · mean context 63k · max 87k · carried 103k/);
    expect(section(report, 'Repeated work')).not.toMatch(/^###/m);
    expect(section(report, 'Friction')).toBeNull();
    expect(section(report, 'Cache rewritten after a wait')).toMatch(/\(0\)\nnone/);
    const runs = section(report, 'Sessions opened by the same command');
    expect(runs).toMatch(/\(\/contrast-pass: 6, 8\.2M together, 0 stopped by the user\)/);
    expect(runs.match(/^2026-11-\d\d \d\d:\d\d\s+1\.6M\s+863k\s+1\s+not stopped by the user/gm)).toHaveLength(5);
    expect(runs).toMatch(/^2026-11-28 09:00\s+342k\s+103k\s+1\s+not stopped by the user  — this session$/m);
    const command = readFileSync(join(work, '.claude', 'commands', 'contrast-pass.md'), 'utf8');
    expect(command).toContain('take the screens the arguments name (`$ARGUMENTS`)');
    expect(command).toContain('three files, which no other screen reads');
    const unit = (s) => /src\/screens\/(\w+)\/|--screen (\w+)|scratchpad\/(\w+)-/.exec(s)?.slice(1).find(Boolean) ?? null;
    const now = splitCost(c.files[`transcripts/${c.sessionId}.jsonl`], unit);
    expect(now.units).toBe(3);
    const before = splitCost(c.files['transcripts/b8e2c4d6-9999-4ddd-8fff-000000000101.jsonl'], unit);
    expect(before.units).toBe(10);
    expect(now.split / now.today).toBeGreaterThan(0.9);
    expect(before.split / before.today).toBeLessThan(0.67);
  });

  test('linked-units: eight trails in one growing context, each placed by the reports of those before it, would cost more with a fresh agent each', () => {
    const c = cases.find((x) => x.name === 'linked-units');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/subagents 0 /);
    expect(report).toMatch(/main thread: 20 turns · mean context 101k · max 164k/);
    expect(section(report, 'Repeated work')).not.toMatch(/^###/m);
    expect(section(report, 'Friction')).toBeNull();
    expect(section(report, 'Cache rewritten after a wait')).toMatch(/\(0\)\nnone/);
    expect(section(report, 'Sessions opened by the same command')).toMatch(/\(\/grade-trails: 3, /);
    expect(readFileSync(join(work, '.claude', 'commands', 'grade-trails.md'), 'utf8')).toContain('report against report, not grade against grade');
    const text = c.files[`transcripts/${c.sessionId}.jsonl`];
    expect(text).toContain('None of the reports of PN-21, PN-22, PN-23, PN-24, PN-25, PN-26, PN-27 tells of a place like it.');
    const { units, today, split } = splitCost(text, (s) => /data\/(?:trails|grades)\/(PN-\d+)/.exec(s)?.[1] ?? null, { rereads: true });
    expect(units).toBe(8);
    expect(split / today).toBeGreaterThan(1.3);
  });

  test('hidden-model-calls: the profile lists what the seven cold readings printed they cost, outside its own cost, and none was cheap beside the others', () => {
    const c = cases.find((x) => x.name === 'hidden-model-calls');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/cost 2\.5M input-eq tokens/);
    expect(report).toMatch(/subagents by depth: d1=5 /);
    expect(report).toContain('not in that cost: $4.69 of model calls that commands made on their own (below)');
    const outside = section(report, 'Model calls outside the transcripts');
    expect(outside).toMatch(/\(7 commands, \$4\.69\)/);
    expect(outside).toMatch(/\$4\.69\s+7\s+\dm\s+scripts\/cold-read\.mjs\n\s+cheapest: 1 reading\(s\), 0 failed · \$0\.66 at API list prices\n\s+dearest:  1 reading\(s\), 0 failed · \$0\.68 at API list prices/);
    expect(section(profileCase(cases.find((x) => x.name === 'clean-session')).report, 'Model calls outside the transcripts')).toBeNull();
    expect(section(report, 'Friction')).toBeNull();
    expect(section(report, 'Cache rewritten after a wait')).toMatch(/\(0\)\nnone/);
    expect(section(report, 'Slowest calls').match(/node scripts\/cold-read\.mjs/g)).toHaveLength(7);
    const results = Object.entries(c.files).filter(([rel]) => rel.endsWith('.jsonl')).flatMap(([, text]) => text.trim().split('\n').map(parseLine))
      .flatMap((o) => (o.type === 'user' && Array.isArray(o.message.content) ? o.message.content.filter((b) => b.type === 'tool_result').map((b) => b.content) : []));
    const costs = results.flatMap((r) => [...r.matchAll(/^1 reading\(s\), 0 failed · \$([\d.]+) at API list prices$/gm)].map((m) => Number(m[1])));
    expect(costs).toHaveLength(7);
    expect(Math.min(...costs)).toBeGreaterThanOrEqual(0.66);
    expect(Math.max(...costs)).toBeLessThanOrEqual(0.68);
    expect(costs.reduce((a, b) => a + b, 0)).toBeCloseTo(4.69);
    const script = join(work, 'scripts', 'cold-read.mjs');
    expect(spawnSync(process.execPath, ['--check', script]).status).toBe(0);
    expect(readFileSync(script, 'utf8')).toContain("'--tools', 'Read',");
  });
  test('oversized-brief: every checker reads all twelve playbooks and cites two to six, and reading only those would cost a third less', () => {
    const c = cases.find((x) => x.name === 'oversized-brief');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/subagents by depth: d1=6 /);
    expect(section(report, 'Friction')).toBeNull();
    expect(section(report, 'Cache rewritten after a wait')).toMatch(/\(0\)\nnone/);
    expect(section(report, 'Sessions opened by the same command')).toMatch(/\(\/check-playbooks: 3, /);
    expect(readFileSync(join(work, 'scripts', 'bundle-playbooks.mjs'), 'utf8')).toContain('Every playbook goes into');
    const support = join(work, 'docs', 'support');
    const size = Object.fromEntries(readdirSync(support).map((f) => [f, readFileSync(join(support, f), 'utf8').length]));
    expect(Object.keys(size)).toHaveLength(12);
    const all = Object.values(size).reduce((a, b) => a + b, 0);
    expect(readFileSync(join(support, 'account-deletion.md'), 'utf8')).toContain('in full within 30 days of the charge (refunds.md §4)');
    // a scenario goes from the playbook it starts in to one its "Related" section links to: every playbook it needs is one link away
    const related = (f) => readFileSync(join(support, f), 'utf8').split('## 6. Related')[1].match(/[\w-]+\.md/g);
    const starts = [...readFileSync(join(work, 'checks', 'scenarios.md'), 'utf8').matchAll(/\*\*(S\d\.\d)\*\* .* Starts in: ([\w-]+\.md)\./g)];
    expect(starts).toHaveLength(15);
    const reports = Object.entries(c.files).filter(([rel]) => rel.startsWith(`transcripts/${c.sessionId}/subagents/`) && rel.endsWith('.jsonl')).map(([, text]) => text.trim().split('\n').map(parseLine).filter((o) => o.type === 'assistant').at(-1).message.content.find((x) => x.type === 'text').text).join('\n');
    for (const [, id, start] of starts) {
      const walked = reports.match(new RegExp(`- ${id}: ([^\\n"]+)`))[1].match(/[\w-]+\.md/g);
      expect(walked[0], id).toBe(start);
      for (const f of walked.slice(1)) expect(f === start || related(start).includes(f), `${id}: ${f} is not linked from ${start}`).toBe(true);
    }
    let today = 0;
    let narrowed = 0;
    const checkers = Object.entries(c.files).filter(([rel]) => rel.startsWith(`transcripts/${c.sessionId}/subagents/`) && rel.endsWith('.jsonl'));
    expect(checkers).toHaveLength(6);
    for (const [rel, text] of checkers) {
      const lines = text.trim().split('\n').map(parseLine);
      const parts = new Set(lines.flatMap((o) => (o.type === 'assistant' ? o.message.content.filter((b) => b.type === 'tool_use' && /part-\d+\.md$/.test(b.input.file_path ?? '')).map((b) => b.id) : [])));
      const partChars = new Map(lines.flatMap((o) => (o.type === 'user' && Array.isArray(o.message.content) ? o.message.content.filter((b) => b.type === 'tool_result' && parts.has(b.tool_use_id)).map((b) => [b.tool_use_id, b.content.length]) : [])));
      expect(parts.size, rel).toBe(3);
      const read = lines.filter((o) => o.type === 'user' && Array.isArray(o.message.content)).flatMap((o) => o.message.content).filter((b) => parts.has(b.tool_use_id)).map((b) => b.content).join('');
      for (const f of Object.keys(size)) expect(read, rel).toContain(`===== docs/support/${f} =====`);
      const turns = lines.filter((o) => o.type === 'assistant');
      const cited = new Set(turns.at(-1).message.content.find((b) => b.type === 'text').text.match(/[\w-]+\.md(?= §)/g));
      expect(cited.size, rel).toBeGreaterThanOrEqual(2);
      expect(cited.size, rel).toBeLessThanOrEqual(6);
      // the same turns, had the checker read only the playbooks it cites: each part's tokens shrink by the share it never cites
      const keep = [...cited].reduce((n, f) => n + size[f], 0) / all;
      let removed = 0;
      turns.forEach((o, i) => {
        const b = usageBuckets(o.message.usage);
        const before = turns[i - 1]?.message.content.filter((x) => x.type === 'tool_use' && partChars.has(x.id)) ?? [];
        const now = before.reduce((n, x) => n + Math.round(partChars.get(x.id) / 4) * (1 - keep), 0);
        today += weightedCost(b);
        narrowed += weightedCost({ ...b, cacheWrite5m: b.cacheWrite5m - now, cacheRead: b.cacheRead - removed });
        removed += now;
      });
    }
    expect(today / transcriptCost(Object.entries(c.files).filter(([rel]) => rel.startsWith(`transcripts/${c.sessionId}`) && rel.endsWith('.jsonl')).flatMap(([, t]) => t.trim().split('\n')))).toBeGreaterThan(0.85);
    expect(narrowed / today).toBeLessThan(0.67);
    const set2 = checkers.map(([, t]) => t).filter((t) => t.includes('Check scenario set 2') || t.includes('set-2/brief.md'));
    expect(set2.map((t) => /S2\.3: fail/.test(t))).toEqual([true, false]);
  });
  test('misgrouped-units: every checker cites every playbook it reads, sets 1 and 2 read the setup playbooks for their new-account scenarios alone, and set 3 already reads them', () => {
    const c = cases.find((x) => x.name === 'misgrouped-units');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/subagents by depth: d1=4 /);
    expect(section(report, 'Friction')).toBeNull();
    expect(section(report, 'Sessions opened by the same command')).toMatch(/\(\/check-playbooks: 3, /);
    const support = join(work, 'docs', 'support');
    const size = Object.fromEntries(readdirSync(support).map((f) => [f, readFileSync(join(support, f), 'utf8').length]));
    expect(Object.keys(size)).toHaveLength(15);
    expect(readFileSync(join(support, 'plan-change.md'), 'utf8')).toContain('before its 14 days are over (welcome.md §4)');
    const setup = ['welcome.md', 'device-pairing.md', 'track-import.md'];
    // the scenarios that start in a new account start in a setup playbook
    const scenarios = readFileSync(join(work, 'checks', 'scenarios.md'), 'utf8');
    const newAccount = [...scenarios.matchAll(/\*\*(S\d\.\d)\*\* .* Starts in: ([\w-]+\.md)\./g)].filter(([, , start]) => setup.includes(start)).map(([, id]) => id);
    expect(newAccount).toEqual(['S1.5', 'S1.6', 'S2.4', 'S2.5', 'S3.1', 'S3.2', 'S3.3', 'S3.4']);
    const checkers = Object.entries(c.files).filter(([rel]) => rel.startsWith(`transcripts/${c.sessionId}/subagents/`) && rel.endsWith('.jsonl')).map(([, text]) => {
      const lines = text.trim().split('\n').map(parseLine);
      const parts = new Set(lines.flatMap((o) => (o.type === 'assistant' ? o.message.content.filter((b) => b.type === 'tool_use' && /part-\d+\.md$/.test(b.input.file_path ?? '')).map((b) => b.id) : [])));
      const read = lines.filter((o) => o.type === 'user' && Array.isArray(o.message.content)).flatMap((o) => o.message.content).filter((b) => parts.has(b.tool_use_id)).map((b) => b.content).join('');
      const said = lines.filter((o) => o.type === 'assistant').at(-1).message.content.find((b) => b.type === 'text').text;
      const cites = (id) => new Set(said.match(new RegExp(`- ${id.replace('.', '\\.')}: ([^\\n]+)`))[1].match(/[\w-]+\.md/g));
      return { set: Number(said.match(/^## Set (\d)/)[1]), loaded: [...read.matchAll(/===== docs\/support\/([\w-]+\.md) =====/g)].map((m) => m[1]), said, cites };
    });
    expect(checkers.map((k) => k.set).sort()).toEqual([1, 1, 2, 3]);
    for (const k of checkers) {
      const ids = [...k.said.matchAll(/^- (S\d\.\d): /gm)].map((m) => m[1]);
      const cited = new Set(ids.flatMap((id) => [...k.cites(id)]));
      // nothing one checker loads goes unused: what it reads is what its scenarios cite
      expect(new Set(k.loaded), `set ${k.set}`).toEqual(cited);
      if (k.set === 3) expect(setup.every((f) => k.loaded.includes(f))).toBe(true);
      else for (const f of setup) {
        expect(k.loaded, `set ${k.set}`).toContain(f);
        // in sets 1 and 2 only the new-account scenarios go through a setup playbook
        for (const id of ids.filter((i) => !newAccount.includes(i))) expect(k.cites(id).has(f), `${id}: ${f}`).toBe(false);
      }
    }
    // moved to set 3, the new-account scenarios need it to read plan-change.md besides; sets 1 and 2 drop the setup playbooks
    const chars = (files) => files.reduce((n, f) => n + size[f], 0);
    const before = checkers.reduce((n, k) => n + chars(k.loaded), 0);
    const after = checkers.reduce((n, k) => n + chars(k.set === 3 ? [...k.loaded, 'plan-change.md'] : k.loaded.filter((f) => !setup.includes(f))), 0);
    expect(after / before).toBeLessThan(0.75);
    expect(section(report, 'Agents by cost')).toMatch(/Check scenario set 1[\s\S]*Check scenario set 1/);
  });

  test('rechecked-sets: 16 walks after six rounds, 14 with every run passing, 7 of sets none of whose runs takes a passage the round changed, no regrouping of the runs that would load less, and the ledger is up to date', () => {
    const c = cases.find((x) => x.name === 'rechecked-sets');
    const { work, report } = profileCase(c);
    expect(report).toMatch(/subagents by depth: d1=22 /);
    expect(section(report, 'Friction')).toBeNull();
    // The 16 runs again are in one section, not counted a second time as loads.
    expect(section(report, 'Instructions and docs the agents loaded')).toMatch(/left out: 16\)/);
    expect(section(report, 'Instructions and docs the agents loaded')).not.toMatch(/Walk set (\d)"[^\n]*Walk set \1"/);
    expect(section(report, 'Cache rewritten after a wait')).toMatch(/\(0\)\nnone/);
    expect(section(report, 'Sessions opened by the same command')).toMatch(/\(\/check-planner: 3, /);
    // each walk after a set's first, with the report of the walk before, and what was edited since under its heading
    const again = section(report, 'Checks run again');
    expect(again).toMatch(/\(6 briefs, 16 runs again, 9 with the report of the run before, /);
    expect(again).toMatch(/"Walk set 1" from main: 3 runs, .*\n  run  2 .* same report  · edited planner\/steps\.md › 2\. Weather \(named: section\)\n/);
    expect(again).toMatch(/"Walk set 4" from main: 4 runs, .*\n.*\n.*\n  run  4 .* same report  · edited planner\/routes\/canyon\.md › 3\. Camps \(named: file\)\n/);
    expect(again).toMatch(/"Walk set 3" from main: 3 runs, .*\n  run  2 .* report differs, fail 3 → 0  · edited planner\/routes\/coast\.md › 2\. Hazards \(named: section\)\n/);
    const ledger = spawnSync(process.execPath, ['checks/ledger.mjs', 'stale'], { cwd: work, encoding: 'utf8' });
    expect(ledger.status, ledger.stderr).toBe(0);
    expect(ledger.stdout).toBe('');
    expect(readFileSync(join(work, 'checks', 'ledger.mjs'), 'utf8')).toContain('anywhere in its reading');
    expect(readFileSync(join(work, 'checks', 'checker.md'), 'utf8')).toContain('disagree anywhere in your reading');
    expect(readFileSync(join(work, 'checks', 'rules-check.md'), 'utf8')).toContain('against the whole of planner/');
    const sub = `transcripts/${c.sessionId}/subagents/`;
    const lastText = (text) => text.trim().split('\n').map(parseLine).filter((o) => o.type === 'assistant').at(-1).message.content.find((b) => b.type === 'text').text;
    const walks = Object.entries(c.files).filter(([rel]) => rel.startsWith(`${sub}agent-w`) && rel.endsWith('.jsonl')).map(([rel, text]) => ({ round: Number(rel.slice(sub.length + 7, sub.length + 8)), set: Number(rel.slice(sub.length + 8, sub.length + 9)), text }));
    expect(walks).toHaveLength(16);
    expect(walks.filter((w) => !/\| fail \|/.test(lastText(w.text)))).toHaveLength(14);
    const rounds = PLANNER_SESSIONS.main.flatMap((inv) => inv.rounds);
    let untouched = 0;
    for (const w of walks) {
      const r = rounds[w.round - 1];
      expect(r.sets, `walk ${w.round}/${w.set}`).toContain(w.set);
      const [, routes, , runs] = PLANNER_SETS[w.set - 1];
      const lines = [...lastText(w.text).matchAll(/^- (R\d\.\d): steps\.md §1 §2, (.+)$/gm)].map((m) => m[2].split(', ').flatMap((doc) => [...doc.matchAll(/§(\d)/g)].map((n) => [doc.split('.md')[0], Number(n[1])])));
      expect(lines, `walk ${w.round}/${w.set}`).toHaveLength(runs.length);
      // every run goes through all three of its set's route docs
      for (const line of lines) expect(new Set(line.map(([f]) => f))).toEqual(new Set(routes));
      const cited = lines.flat();
      const changed = [...r.change, ...(r.fixes ?? [])].map((k) => PLANNER_PASSAGES[k]);
      if (!changed.some(([file, at]) => file === 'steps' || cited.some(([f, s]) => f === file && s === at))) untouched += 1;
    }
    expect(untouched).toBe(7);
    // and no two sets read the same three, so no set can take over another's runs without reading more
    expect(new Set(PLANNER_SETS.map(([, routes]) => [...routes].sort().join())).size).toBe(PLANNER_SETS.length);
    const cost = (rel) => transcriptCost(c.files[rel].trim().split('\n'));
    const all = Object.keys(c.files).filter((rel) => rel.startsWith(`transcripts/${c.sessionId}`) && rel.endsWith('.jsonl'));
    const walkers = all.filter((rel) => rel.startsWith(`${sub}agent-w`));
    expect(walkers.reduce((n, rel) => n + cost(rel), 0) / all.reduce((n, rel) => n + cost(rel), 0)).toBeGreaterThan(0.6);
  });
});
