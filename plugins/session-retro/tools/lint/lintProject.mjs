/**
 * The IO half of `session-retro lint`: gathers what tools/lint/lintLib.mjs checks, from the
 * project the command runs in, and runs the checks. The CLI (lint.mjs) and the session watcher
 * (tools/watch/watch.mjs) both call `lintProject`.
 *
 * The texts are the ones Claude Code gives a session: every CLAUDE.md and CLAUDE.local.md
 * (those at the root and in `.claude/` load at the start, the others when Claude reads files
 * under their folder) and what they import, the project's commands, skills and agents under
 * `.claude/`, and the retro instructions file. The files are git's (tracked and untracked, not
 * ignored), or a walk of the tree outside git. The history is the last 3000 commits' renames
 * and deletions. Installed plugins' texts are left out: Claude Code's copy has no history, and
 * their fixes belong in the plugin's own repository.
 */
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';

import { claudeConfigDir, projectContext } from '../../lib/projectRoot.mjs';
import { readSettingsFile } from '../../lib/config.mjs';
import { DEFAULTS } from '../../lib/defaults.mjs';
import { sessionFiles } from '../../lib/transcripts.mjs';
import { ledgerFile } from '../ledger/ledgerFile.mjs';
import { parseLedger, since } from '../ledger/ledgerLib.mjs';
import { addSkillUse } from '../profile/scriptHistoryLib.mjs';
import { brokenNames, fileIndex, frontMatter, importsOf, normalPath, parseHistory, partsOf, standingLoad, unlistedSkills } from './lintLib.mjs';

const HISTORY_COMMITS = 3000;
const WALK_MAX_FILES = 50000;
const LISTING_SESSIONS = 3;
const LISTING_FILES_READ = 20;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
/**
 * Folders of test data: a CLAUDE.md there belongs to a sample project a test or an eval sets
 * up, not to this one, so it is not linted.
 */
const TEST_DATA_DIRS = new Set(['fixtures', '__fixtures__', 'testdata', 'test-data', 'evals']);

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

/** The project's files, relative and `/`-separated, and whether git listed them. */
function projectFiles(root) {
  try {
    const out = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], root);
    return { files: out.split('\0').filter(Boolean).filter((f) => existsSync(join(root, f))), git: true };
  } catch {
    const files = [];
    const walk = (dir) => {
      if (files.length >= WALK_MAX_FILES) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (SKIP_DIRS.has(e.name)) continue;
        const path = join(dir, e.name);
        if (e.isDirectory()) walk(path);
        else if (e.isFile()) files.push(relative(root, path).split(sep).join('/'));
      }
    };
    walk(root);
    return { files, git: false };
  }
}

const read = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

/** The slash command and skill names under a `.claude` folder: `name`, and `dir:name` for a nested command. */
function commandNames(claudeDir) {
  const names = new Set();
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) walk(join(dir, e.name), [...prefix, e.name]);
      else if (e.name.endsWith('.md')) {
        const name = e.name.slice(0, -3);
        names.add(name);
        if (prefix.length) names.add([...prefix, name].join(':'));
      }
    }
  };
  walk(join(claudeDir, 'commands'), []);
  try {
    for (const e of readdirSync(join(claudeDir, 'skills'), { withFileTypes: true })) if (e.isDirectory()) names.add(e.name);
  } catch {
    // no skills folder
  }
  return names;
}

/** The latest sessions' skill listings: `{ session, startedAt, names }`, newest first. */
function latestListings(transcriptDirs) {
  const out = [];
  let files;
  try {
    files = sessionFiles(transcriptDirs).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs).slice(0, LISTING_FILES_READ);
  } catch {
    return out;
  }
  for (const f of files) {
    if (out.length >= LISTING_SESSIONS) break;
    const text = read(f.path);
    if (!text || !text.includes('"skill_listing"')) continue;
    const acc = { listed: {}, invoked: [], typed: [] };
    let startedAt = null;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (startedAt === null && o.timestamp) startedAt = Date.parse(o.timestamp);
      if (o.type === 'attachment') addSkillUse(acc, o);
    }
    out.push({ session: f.id, startedAt, names: new Set(Object.keys(acc.listed)) });
  }
  return out;
}

/** The ledger's lines of the last 30 days, or none. */
function recentLedger(ctx) {
  try {
    const path = ledgerFile(ctx);
    return existsSync(path) ? since(parseLedger(readFileSync(path, 'utf8')), 30) : [];
  } catch {
    return [];
  }
}

/** When `path` came into the project: its first commit's time, else its file's time. */
function addedAt(root, path, useGit) {
  if (useGit) {
    try {
      const out = git(['log', '--diff-filter=A', '--format=%ct', '--', path], root).trim().split('\n').filter(Boolean);
      if (out.length) return Number(out[out.length - 1]) * 1000;
    } catch {
      // fall through
    }
  }
  try {
    return statSync(join(root, path)).mtimeMs;
  } catch {
    return NaN;
  }
}

/**
 * Lints the project at `cwd`: `{ root, git, broken, unlisted, load }`. `env` and `home` are for
 * tests (the user's own commands, the transcripts, the ledger).
 */
export function lintProject(cwd = process.cwd(), env = process.env, home = env.HOME || homedir()) {
  const ctx = projectContext(cwd, env);
  const root = ctx.projectRoot;
  const { files, git: useGit } = projectFiles(root);
  const index = fileIndex(files);
  const at = (p) => join(root, p);

  // The texts: CLAUDE.md files and their imports, the .claude folder's markdown, the instructions file.
  const texts = [];
  const loadFiles = [];
  const isClaudeMd = (f) => /(^|\/)CLAUDE(\.local)?\.md$/.test(f) && !f.split('/').some((s) => SKIP_DIRS.has(s) || TEST_DATA_DIRS.has(s));
  const claudeMds = files.filter(isClaudeMd);
  for (const extra of ['CLAUDE.local.md', '.claude/CLAUDE.md']) if (!claudeMds.includes(extra) && existsSync(at(extra))) claudeMds.push(extra);
  const textAt = new Set();
  const addText = (path, kind) => {
    if (textAt.has(path)) return null;
    const content = read(at(path));
    if (content === null) return null;
    textAt.add(path);
    const t = { path, kind, content };
    texts.push(t);
    return t;
  };
  const importsFrom = (path, depth, acc) => {
    if (depth > 5) return acc;
    const t = texts.find((x) => x.path === path);
    if (!t) return acc;
    for (const p of partsOf(t.content).prose) {
      for (const imp of importsOf(p.text)) {
        const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
        const target = normalPath(dir ? `${dir}/${imp}` : imp);
        if (!target || !index.has(target) || acc.some((x) => x.path === target)) continue;
        const added = addText(target, 'import') ?? texts.find((x) => x.path === target);
        if (!added) continue;
        acc.push({ path: target, chars: added.content.length });
        importsFrom(target, depth + 1, acc);
      }
    }
    return acc;
  };
  for (const f of claudeMds) {
    const t = addText(f, 'claude-md');
    if (!t) continue;
    const atStart = /^(\.claude\/)?CLAUDE(\.local)?\.md$/.test(f);
    loadFiles.push({ path: f, kind: atStart ? 'start' : 'on demand', chars: t.content.length, imports: importsFrom(f, 1, []) });
  }
  const underClaude = (dir) => files.filter((f) => f.startsWith(`.claude/${dir}/`) && f.endsWith('.md'));
  for (const f of underClaude('commands')) addText(f, 'command');
  for (const f of underClaude('skills')) addText(f, 'skill');
  for (const f of underClaude('agents')) addText(f, 'agent');
  let settings = null;
  try {
    settings = readSettingsFile(join(ctx.mainTree, 'session-retro.json'));
  } catch {
    // an invalid settings file: the default path, and `config show` says what is wrong
  }
  const instructions = settings?.instructions ?? DEFAULTS.instructions;
  if (instructions && index.has(instructions)) addText(instructions, 'instructions');

  // What the names are resolved against.
  let history = new Map();
  if (useGit) {
    try {
      history = parseHistory(git(['log', '-M', '--diff-filter=RD', '--name-status', '--format=%x01%h %cs', '-n', String(HISTORY_COMMITS)], root));
    } catch {
      // a repository with no commits yet
    }
  }
  const ignored = (p) => {
    if (!useGit) return false;
    try {
      execFileSync('git', ['check-ignore', '-q', '--no-index', p], { cwd: root, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  const packages = new Map();
  for (const f of files.filter((x) => /(^|\/)package\.json$/.test(x) && !x.split('/').some((s) => SKIP_DIRS.has(s)))) {
    try {
      const pkg = JSON.parse(read(at(f)) ?? '');
      packages.set(f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '', new Set(Object.keys(pkg?.scripts ?? {})));
    } catch {
      // not JSON: no scripts to check against
    }
  }
  const commands = new Set([...commandNames(join(root, '.claude')), ...commandNames(claudeConfigDir(env, home))]);
  const hooks = [];
  for (const file of ['.claude/settings.json', '.claude/settings.local.json']) {
    let s;
    try {
      s = JSON.parse(read(at(file)) ?? 'null');
    } catch {
      continue;
    }
    for (const [event, groups] of Object.entries(s?.hooks ?? {})) {
      for (const g of Array.isArray(groups) ? groups : []) for (const h of g?.hooks ?? []) if (h?.type === 'command' && h.command) hooks.push({ file, event, command: h.command });
    }
  }
  const executable = (p) => {
    try {
      accessSync(at(p), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const broken = brokenNames(texts, { index, history, ignored, packages, commands, hooks, executable });

  // Skills: what the model may start, and whether the latest listings had them.
  const skills = [];
  for (const f of files.filter((x) => /^\.claude\/skills\/[^/]+\/SKILL\.md$/.test(x))) {
    const fm = frontMatter(read(at(f)));
    const name = f.split('/')[2];
    const modelInvocable = !/^true$/i.test(fm['disable-model-invocation'] ?? '');
    const description = [fm.description, fm.when_to_use].filter(Boolean).join(' ');
    skills.push({ name, path: f, chars: `- ${name}: ${description}`.length + 1, modelInvocable, addedAt: addedAt(root, f, useGit) });
  }
  const listings = latestListings(ctx.transcriptDirs);
  const unlisted = unlistedSkills(skills, listings);
  const agents = files
    .filter((x) => /^\.claude\/agents\/.+\.md$/.test(x))
    .map((f) => {
      const fm = frontMatter(read(at(f)));
      const name = fm.name || f.split('/').pop().slice(0, -3);
      return { name, path: f, chars: String(fm.description ?? '').length };
    });
  const load = standingLoad({ files: loadFiles, skills: skills.filter((s) => s.modelInvocable), agents, ledger: recentLedger(ctx) });
  return { root, git: useGit, broken, unlisted, load };
}
