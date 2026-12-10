/**
 * `session-retro setup`: finds the settings of the project it runs in and writes
 * `session-retro.json` at the main tree's root. Detection has a pure half (every
 * function up to `detect`, tested without a project) and an IO half (`collect`,
 * which reads the tracked files, the manifests and the transcripts).
 *
 *   session-retro setup [--print] [--json] [--instructions <path>]
 *                       [--script-dir <dir>]... [--run-manifest <glob>]...
 *                       [--remove-script-dir <dir>]... [--remove-run-manifest <glob>]...
 *
 *   --print               detect and print; write nothing
 *   --json                print { settings, effective, settingsFile, unsure } as JSON, for the
 *                         retro skill; writes nothing (it implies --print)
 *   --instructions <path> the retro instructions file, relative to the main tree
 *   --script-dir <dir>    a script folder to add to the detected ones (an answer to an
 *                         `unsure` scriptDirs item); repeatable
 *   --run-manifest <glob> a run manifest glob to add to the detected ones (an answer to an
 *                         `unsure` runManifests item); repeatable
 *   --remove-script-dir <dir>, --remove-run-manifest <glob>
 *                         take a value out of the settings; repeatable
 *   --help                this text
 *
 * What it detects, for each settings key (docs/settings.md has the same in prose):
 *   scriptDirs    the top-level tracked folders among scripts, tools, bin, hack and dev that
 *                 hold a tracked script file. Any other top-level folder, and any nested
 *                 folder with one of those names (apps/site/scripts), that Bash calls of this
 *                 project's transcripts of the last 30 days ran a script from in at least
 *                 three sessions is offered as an unsure candidate.
 *   runManifests  JSON files under the main tree (untracked and ignored ones included, at most
 *                 four path segments deep, not node_modules, .git or a worktree) whose
 *                 top-level `sessions` array holds a session with a transcript in this project,
 *                 grouped into a glob by turning the one segment that varies into `*`. A
 *                 glob matching several files is detected; a single file is an unsure candidate.
 *   instructions  .claude/session-retro.md, unless a file whose first heading is
 *                 "# Retro instructions" lies under docs/ (or --instructions names one).
 *
 * The file is written with sorted keys and leaves out every key equal to its default. Run again,
 * a valid file that is already there is the starting point: detection adds to its scriptDirs and
 * runManifests, --instructions replaces its instructions, and a value leaves it only through a
 * --remove flag or because its folder (no longer tracked) or glob (no longer matching a file)
 * is gone, which setup reports as `dropped`. An invalid file is replaced, and setup says so.
 *
 * Exit codes: 0 done, 1 an answer that is not valid (a path outside the project, a folder that
 * is not tracked), 2 used wrongly.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { defaultScriptDirs, trackedDirsOf, readSettingsFile, trackedFiles as listTrackedFiles, validateSettings } from './config.mjs';
import {
  DEFAULTS,
  INSTRUCTIONS_HEADING,
  SCRIPT_EXTENSIONS,
  SETTINGS_VERSION,
  SETUP_MANIFEST_MAX_SEGMENTS,
  SETUP_MIN_SCRIPT_SESSIONS,
  SETUP_SCRIPT_DIR_NAMES,
} from './defaults.mjs';
import { RetroError, UsageError } from './errors.mjs';
import { expandGlob, matchGlob } from './glob.mjs';
import { projectContext, projectRoots } from './projectRoot.mjs';
import { allTranscripts, sessionFiles } from './transcripts.mjs';
import { scriptRunsIn } from '../tools/profile/scriptHistoryLib.mjs';
import { parseLine } from '../tools/profile/sessionLib.mjs';

export const SETUP_USAGE = [
  'usage: session-retro setup [--print] [--json] [--instructions <path>] [--script-dir <dir>]... [--run-manifest <glob>]...',
  '',
  '  --print                 detect and print; write nothing',
  '  --json                  print { settings, effective, settingsFile, unsure } as JSON; writes nothing',
  '  --instructions <path>   the retro instructions file, relative to the main tree',
  '  --script-dir <dir>      add a script folder to the detected ones (repeatable)',
  '  --run-manifest <glob>   add a run manifest glob to the detected ones (repeatable)',
  '  --remove-script-dir <dir>      take a script folder out of the settings (repeatable)',
  '  --remove-run-manifest <glob>   take a run manifest glob out of the settings (repeatable)',
  '  --help                  this text',
  '',
  'Without --print and --json it writes session-retro.json at the main tree root, leaving out',
  'every key equal to its default. The flags answer what detection was unsure of. A valid file that',
  'is already there is the starting point: nothing in it is dropped unless a --remove flag names it',
  'or its folder or glob no longer exists (reported as dropped); an invalid file is replaced.',
].join('\n');

const SCRIPT_EXT_RE = new RegExp(`\\.(?:${SCRIPT_EXTENSIONS.join('|')})$`);

// ── scriptDirs ───────────────────────────────────────────────────────────────

/** The top-level folders among the conventional names that hold a tracked script file, sorted. */
export function confidentScriptDirs(trackedFiles, names = SETUP_SCRIPT_DIR_NAMES) {
  const found = new Set();
  for (const f of trackedFiles) {
    const i = f.indexOf('/');
    if (i > 0 && SCRIPT_EXT_RE.test(f) && names.includes(f.slice(0, i))) found.add(f.slice(0, i));
  }
  return [...found].sort();
}

/**
 * The folder a script path (relative to the project) counts toward: its top-level folder
 * when that has a conventional name; else the shallowest nested folder with one
 * (`apps/site/scripts/x.mjs` → `apps/site/scripts`); else its top-level folder. Null for a
 * file at the project's root.
 */
export function candidateDirOf(rel, names = SETUP_SCRIPT_DIR_NAMES) {
  const dirs = rel.split('/').slice(0, -1);
  if (!dirs.length || dirs[0] === 'node_modules') return null;
  if (names.includes(dirs[0])) return dirs[0];
  for (let i = 1; i < dirs.length; i++) if (names.includes(dirs[i])) return dirs.slice(0, i + 1).join('/');
  return dirs[0];
}

/** A tracked file that is a test or a fixture, not a tool. */
const NOT_A_TOOL_RE = /\.(?:test|spec)\.|__tests__|(?:^|\/)fixtures?\//;

/**
 * Which sessions ran a tracked script from which folder: Map folder → Set of session ids.
 * `calls` are `{ session, command, cwd }` (the Bash calls); `tracked` is a Set of tracked
 * files. A test or a fixture run by a command is not a tool.
 */
export function scriptDirEvidence(calls, { tracked, roots = [] }) {
  const by = new Map();
  for (const { session, command, cwd = null } of calls) {
    for (const rel of scriptRunsIn(command, { cwd, roots })) {
      if (!tracked.has(rel) || NOT_A_TOOL_RE.test(rel)) continue;
      const dir = candidateDirOf(rel);
      if (!dir) continue;
      if (!by.has(dir)) by.set(dir, new Set());
      by.get(dir).add(session);
    }
  }
  return by;
}

/** The folders the calls ran scripts from in at least `minSessions` sessions and detection has not taken: [{ dir, sessions }], most used first. */
export function scriptDirCandidates(evidence, { exclude = [], minSessions = SETUP_MIN_SCRIPT_SESSIONS } = {}) {
  const skip = new Set(exclude);
  return [...evidence.entries()]
    .filter(([dir, sessions]) => !skip.has(dir) && sessions.size >= minSessions)
    .map(([dir, sessions]) => ({ dir, sessions: sessions.size }))
    .sort((a, b) => b.sessions - a.sessions || (a.dir < b.dir ? -1 : 1));
}

const BASH_CALL = Buffer.from('"name":"Bash","input":{');

/**
 * The Bash calls of a transcript (its text or bytes): [{ command, cwd }]. It looks for the
 * call's own marker in the bytes and decodes only the lines that carry one, since a
 * month of transcripts is gigabytes and almost none of it is a Bash call.
 */
export function bashCallsIn(source) {
  const buf = typeof source === 'string' ? Buffer.from(source) : source;
  const out = [];
  let pos = 0;
  while ((pos = buf.indexOf(BASH_CALL, pos)) >= 0) {
    const start = buf.lastIndexOf(10, pos) + 1;
    let end = buf.indexOf(10, pos);
    if (end < 0) end = buf.length;
    pos = end;
    const o = parseLine(buf.toString('utf8', start, end));
    for (const block of Array.isArray(o?.message?.content) ? o.message.content : []) {
      if (block?.type === 'tool_use' && block.name === 'Bash' && typeof block.input?.command === 'string') {
        out.push({ command: block.input.command, cwd: typeof o.cwd === 'string' ? o.cwd : null });
      }
    }
  }
  return out;
}

// ── runManifests ─────────────────────────────────────────────────────────────

/** Whether a JSON text is a run manifest here: a top-level `sessions` array holding a known session id. */
export function isRunManifest(text, knownSessions) {
  if (!text.includes('"sessions"')) return false;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  return Array.isArray(parsed?.sessions) && parsed.sessions.some((id) => typeof id === 'string' && knownSessions.has(id));
}

/**
 * Groups manifest paths into globs. Files with the same depth and file name that differ in
 * exactly one folder segment form one glob (that segment becomes `*`); where several segments
 * differ the files are split by the first of them and each part is grouped again; a file that
 * fits no other is its own group. Returns [{ glob, paths }], the glob being the path itself
 * for a group of one.
 */
export function groupManifestPaths(paths) {
  const byShape = new Map();
  for (const p of [...new Set(paths)].sort()) {
    const segs = p.split('/');
    const key = `${segs.length}\0${segs[segs.length - 1]}`;
    if (!byShape.has(key)) byShape.set(key, []);
    byShape.get(key).push(segs);
  }
  const out = [];
  const emit = (members) => {
    const n = members[0].length;
    const varying = [];
    for (let i = 0; i < n - 1; i++) if (new Set(members.map((m) => m[i])).size > 1) varying.push(i);
    if (varying.length > 1) {
      const parts = new Map();
      for (const m of members) {
        const k = m[varying[0]];
        if (!parts.has(k)) parts.set(k, []);
        parts.get(k).push(m);
      }
      for (const part of parts.values()) emit(part);
      return;
    }
    const glob = members[0].map((s, i) => (i === varying[0] ? '*' : s)).join('/');
    out.push({ glob, paths: members.map((m) => m.join('/')) });
  };
  for (const members of byShape.values()) emit(members);
  return out.sort((a, b) => (a.glob < b.glob ? -1 : 1));
}

/**
 * The files with a `.json` extension under `root` at most `maxSegments` path segments deep,
 * as sorted relative paths: untracked and ignored files included; never `node_modules`, `.git`,
 * `.claude/worktrees` or a folder of `excludeDirs` (relative paths of worktrees inside the tree).
 * `readdir(dir)` returns [{ name, isDirectory, isFile }] and may be replaced in tests.
 */
export function findJsonFiles(root, { maxSegments = SETUP_MANIFEST_MAX_SEGMENTS, excludeDirs = [], readdir = defaultReaddir } = {}) {
  const skip = new Set(['.claude/worktrees', ...excludeDirs]);
  const out = [];
  const walk = (rel, depth) => {
    for (const e of readdir(join(root, rel))) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isFile) {
        if (depth + 1 <= maxSegments && e.name.endsWith('.json')) out.push(child);
      } else if (e.isDirectory && depth + 1 < maxSegments && e.name !== 'node_modules' && e.name !== '.git' && !skip.has(child)) {
        walk(child, depth + 1);
      }
    }
  };
  walk('', 0);
  return out.sort();
}

function defaultReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, isDirectory: e.isDirectory(), isFile: e.isFile() }));
  } catch {
    return [];
  }
}

/** For a lone manifest: the glob that turns its run folder into `*` (when it has one), then the file itself. */
export function loneManifestCandidates(path) {
  const segs = path.split('/');
  return segs.length >= 3 ? [[...segs.slice(0, -2), '*', segs[segs.length - 1]].join('/'), path] : [path];
}

// ── instructions ─────────────────────────────────────────────────────────────

/** Whether a markdown text's first heading is the retro instructions heading (front matter and blank lines skipped). */
export function isRetroInstructions(text) {
  let body = text.replace(/^﻿/, '');
  if (/^---\s*\n/.test(body)) {
    const end = body.indexOf('\n---', 3);
    if (end >= 0) body = body.slice(end + 4);
  }
  const first = body.split('\n').find((l) => l.trim() !== '');
  return first !== undefined && first.trim() === INSTRUCTIONS_HEADING;
}

/** The markdown files under `<root>/docs` (at most three folders deep) whose first heading is the retro one, sorted. */
export function findInstructionsUnderDocs(root, { read = (p) => readFileSync(p, 'utf8').slice(0, 2000), readdir = defaultReaddir } = {}) {
  const out = [];
  const walk = (rel, depth) => {
    for (const e of readdir(join(root, rel))) {
      const child = `${rel}/${e.name}`;
      if (e.isFile && e.name.endsWith('.md')) {
        let head = '';
        try {
          head = read(join(root, child));
        } catch {
          continue;
        }
        if (isRetroInstructions(head)) out.push(child);
      } else if (e.isDirectory && depth < 3 && e.name !== 'node_modules') walk(child, depth + 1);
    }
  };
  walk('docs', 1);
  return out.sort();
}

// ── The detection ────────────────────────────────────────────────────────────

/**
 * The settings detected from what the project holds. Inputs (all plain data):
 *   trackedFiles   the tracked files, relative
 *   evidence       Map folder → Set of sessions that ran a tracked script from it
 *   manifests      the run manifest paths found (relative)
 *   instructions   { atDefault: boolean, underDocs: string[] }
 * Returns { settings, effective, unsure }. `settings` is what the file would hold (a key equal to
 * its default left out, keys sorted); `effective` has every key; `unsure` is
 * [{ key, candidates, why }]: the questions the owner has to answer, each candidate a value to add.
 */
export function detect({ trackedFiles, evidence = new Map(), manifests = [], instructions = { atDefault: false, underDocs: [] } }) {
  const unsure = [];

  const confident = confidentScriptDirs(trackedFiles);
  const candidates = scriptDirCandidates(evidence, { exclude: confident });
  if (candidates.length) {
    unsure.push({
      key: 'scriptDirs',
      candidates: candidates.map((c) => c.dir),
      why: `Bash calls ran a tracked script from ${candidates.map((c) => `${c.dir} (${c.sessions} sessions)`).join(', ')}, which are not among the usual script folders; add any that hold the project's committed tools.`,
    });
  }

  const runManifests = [];
  for (const group of groupManifestPaths(manifests)) {
    if (group.paths.length >= 2) {
      runManifests.push(group.glob);
    } else {
      unsure.push({
        key: 'runManifests',
        candidates: loneManifestCandidates(group.paths[0]),
        why: `${group.paths[0]} lists a session of this project and is the only file of its kind: add the file itself, or the glob over its run folder when every run writes a file like it.`,
      });
    }
  }

  let instructionsPath = DEFAULTS.instructions;
  if (!instructions.atDefault && instructions.underDocs.length === 1) instructionsPath = instructions.underDocs[0];
  else if (!instructions.atDefault && instructions.underDocs.length > 1) {
    unsure.push({
      key: 'instructions',
      candidates: instructions.underDocs,
      why: `${instructions.underDocs.length} files under docs/ begin with "${INSTRUCTIONS_HEADING}"; choose the one this project's retros read.`,
    });
  }

  return finish({ scriptDirs: confident, runManifests: runManifests.sort(), instructions: instructionsPath }, unsure, trackedFiles);
}

/** The result shape from the effective values: `settings` leaves out defaults. */
function finish(effective, unsure, trackedFiles, extra = {}) {
  const defaultDirs = [...defaultScriptDirs(trackedDirsOf(trackedFiles))].sort();
  const settings = {};
  if (JSON.stringify(effective.instructions) !== JSON.stringify(DEFAULTS.instructions)) settings.instructions = effective.instructions;
  if (effective.runManifests.length) settings.runManifests = effective.runManifests;
  if (JSON.stringify([...effective.scriptDirs].sort()) !== JSON.stringify(defaultDirs)) settings.scriptDirs = effective.scriptDirs;
  return { settings, effective, unsure, trackedFiles, dropped: extra.dropped ?? [], existing: extra.existing ?? 'absent', existingProblems: extra.existingProblems ?? [] };
}

/** The unsure items an effective value set has answered: a candidate already in it (or, for a manifest, matched by one of its globs) settles the item's candidate. */
function settle(unsure, effective) {
  return unsure
    .map((u) => {
      if (u.key === 'instructions') return u;
      const have = effective[u.key];
      const covered = (c) => have.includes(c) || (u.key === 'runManifests' && have.some((g) => matchGlob(g, c)));
      return { ...u, candidates: u.candidates.filter((c) => !covered(c)) };
    })
    .filter((u) => u.key === 'instructions' || u.candidates.length);
}

/**
 * Starts from the settings file that is already there (`existing`, a valid raw settings object,
 * or null): its values are the owner's earlier choices, so detection only adds to them. A
 * `scriptDirs` entry whose folder is no longer tracked (`isTrackedDir`) and a `runManifests`
 * glob that no longer matches a file (`globMatches`) are dropped and listed in `dropped`;
 * `instructions` in the file replaces the detected one.
 */
export function mergeExisting(detection, existing, { isTrackedDir, globMatches }) {
  if (!existing) return detection;
  const dropped = [];
  const keep = (key, values, alive, why) =>
    (values ?? []).filter((v) => {
      if (alive(v)) return true;
      dropped.push({ key, value: v, why });
      return false;
    });
  const kept = {
    scriptDirs: keep('scriptDirs', existing.scriptDirs, isTrackedDir, 'the folder is no longer a tracked folder of the project'),
    runManifests: keep('runManifests', existing.runManifests, globMatches, 'the glob no longer matches any file'),
  };
  const union = (list, more) => [...new Set([...list, ...more])].sort();
  const effective = {
    scriptDirs: union(detection.effective.scriptDirs, kept.scriptDirs),
    runManifests: union(detection.effective.runManifests, kept.runManifests),
    instructions: existing.instructions ?? detection.effective.instructions,
  };
  const unsure = settle(detection.unsure, effective).filter((u) => !(u.key === 'instructions' && existing.instructions !== undefined));
  return finish(effective, unsure, detection.trackedFiles, { dropped, existing: 'valid' });
}

/**
 * Applies the owner's answers (the flags) to a detection: `scriptDirs` and `runManifests` are
 * added to the detected values, `removeScriptDirs` and `removeRunManifests` take values out,
 * `instructions` replaces the detected one. An `unsure` item is settled when an answer is one of
 * its candidates (any `--instructions` settles its key).
 */
export function applyAnswers(detection, answers) {
  const add = (list, more) => [...new Set([...list, ...more])].sort();
  const without = (list, gone) => list.filter((v) => !gone.includes(v));
  const effective = {
    scriptDirs: without(add(detection.effective.scriptDirs, answers.scriptDirs ?? []), answers.removeScriptDirs ?? []),
    runManifests: without(add(detection.effective.runManifests, answers.runManifests ?? []), answers.removeRunManifests ?? []),
    instructions: answers.instructions ?? detection.effective.instructions,
  };
  const given = { scriptDirs: answers.scriptDirs ?? [], runManifests: answers.runManifests ?? [] };
  const unsure = detection.unsure.filter((u) => {
    if (u.key === 'instructions') return answers.instructions === undefined;
    return !u.candidates.some((c) => given[u.key].includes(c));
  });
  return finish(effective, unsure, detection.trackedFiles, detection);
}

/** The file's text: version 1 and the non-default keys, sorted. */
export function settingsFileText(settings) {
  const body = { version: SETTINGS_VERSION, ...settings };
  const sorted = Object.fromEntries(Object.keys(body).sort().map((k) => [k, body[k]]));
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

/** Cleans a path answer: a leading `./` and trailing `/` dropped. */
const cleanPath = (p) => p.trim().replace(/^\.\//, '').replace(/\/+$/, '');

/** Parses the `setup` arguments; throws a UsageError for one it does not know. */
export function parseSetupArgs(args) {
  const a = { print: false, json: false, help: false, scriptDirs: [], runManifests: [], removeScriptDirs: [], removeRunManifests: [] };
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    const value = () => {
      if (args[i + 1] === undefined || args[i + 1].startsWith('--')) throw new UsageError(`setup: ${t} needs a value`);
      return args[++i];
    };
    if (t === '--print') a.print = true;
    else if (t === '--json') a.json = true;
    else if (t === '--help' || t === '-h') a.help = true;
    else if (t === '--instructions') a.instructions = cleanPath(value());
    else if (t === '--script-dir') a.scriptDirs.push(cleanPath(value()));
    else if (t === '--run-manifest') a.runManifests.push(cleanPath(value()));
    else if (t === '--remove-script-dir') a.removeScriptDirs.push(cleanPath(value()));
    else if (t === '--remove-run-manifest') a.removeRunManifests.push(cleanPath(value()));
    else throw new UsageError(`setup: unknown argument "${t}"\n${SETUP_USAGE}`);
  }
  return a;
}

// ── The IO half ──────────────────────────────────────────────────────────────

/** The Bash calls of the project's transcripts modified in the last `days` days: [{ session, command, cwd }]. */
export function readBashCalls(transcriptDirs, { days = DEFAULTS.historyDays, now = Date.now() } = {}) {
  const since = now - days * 864e5;
  const calls = [];
  for (const t of allTranscripts(transcriptDirs)) {
    let bytes;
    try {
      if (statSync(t.path).mtimeMs < since) continue;
      bytes = readFileSync(t.path);
    } catch {
      continue;
    }
    for (const call of bashCallsIn(bytes)) calls.push({ session: t.session, ...call });
  }
  return calls;
}

/** Reads the project and detects its settings. */
export function collect(ctx) {
  const tracked = listTrackedFiles(ctx.projectRoot);
  const trackedSet = new Set(tracked);
  const sessions = new Set(sessionFiles(ctx.transcriptDirs).map((s) => s.id));
  const roots = projectRoots(ctx);

  const evidence = scriptDirEvidence(readBashCalls(ctx.transcriptDirs), { tracked: trackedSet, roots });

  const inTree = roots.filter((r) => r.startsWith(`${ctx.mainTree}/`)).map((r) => r.slice(ctx.mainTree.length + 1));
  const manifests = [];
  for (const rel of findJsonFiles(ctx.mainTree, { excludeDirs: inTree })) {
    try {
      const path = join(ctx.mainTree, rel);
      if (statSync(path).size > 1024 * 1024) continue;
      if (isRunManifest(readFileSync(path, 'utf8'), sessions)) manifests.push(rel);
    } catch {
      // unreadable: not a manifest
    }
  }

  const atDefault = existsSync(join(ctx.mainTree, DEFAULTS.instructions));
  const underDocs = atDefault ? [] : findInstructionsUnderDocs(ctx.mainTree);
  return detect({ trackedFiles: tracked, evidence, manifests, instructions: { atDefault, underDocs } });
}

/** The lines `setup` prints for a detection. */
export function describeDetection(detection, { wrote = null, settingsFile }) {
  const list = (items) => (items.length ? items.join(', ') : '(none)');
  const mark = (key) => (key in detection.settings ? '' : '  [default]');
  const lines = [
    wrote ? `wrote ${wrote}` : `detected (nothing written; the file would be ${settingsFile})`,
    '',
    `scriptDirs      ${list(detection.effective.scriptDirs)}${mark('scriptDirs')}`,
    `runManifests    ${list(detection.effective.runManifests)}${mark('runManifests')}`,
    `instructions    ${detection.effective.instructions}${mark('instructions')}`,
  ];
  if (detection.existing === 'invalid') {
    lines.push('', `the file that is there is not valid and is replaced (${detection.existingProblems.join('; ')})`);
  }
  if (detection.dropped.length) {
    lines.push('', 'dropped from the file that was there:');
    for (const d of detection.dropped) lines.push(`  ${d.key}: ${d.value}  (${d.why})`);
  }
  if (detection.unsure.length) {
    lines.push('', 'unsure (left out; answer with --script-dir, --run-manifest or --instructions):');
    for (const u of detection.unsure) lines.push(`  ${u.key}: ${u.candidates.join(' | ')}`, `    ${u.why}`);
  }
  return lines;
}

/** The answers' own checks: relative, inside the project, and a script folder that is tracked. */
function checkAnswers(answers, trackedDirs) {
  const problems = validateSettings({
    version: SETTINGS_VERSION,
    ...(answers.scriptDirs.length ? { scriptDirs: answers.scriptDirs } : {}),
    ...(answers.runManifests.length ? { runManifests: answers.runManifests } : {}),
    ...(answers.instructions !== undefined ? { instructions: answers.instructions } : {}),
  }).map((e) => `${e.path}: ${e.message}`);
  for (const v of answers.scriptDirs) if (answers.removeScriptDirs.includes(v)) problems.push(`${v}: named by both --script-dir and --remove-script-dir`);
  for (const v of answers.runManifests) if (answers.removeRunManifests.includes(v)) problems.push(`${v}: named by both --run-manifest and --remove-run-manifest`);
  for (const d of answers.scriptDirs) if (!trackedDirs.has(d)) problems.push(`--script-dir ${d}: not a tracked folder of this project`);
  if (problems.length) throw new RetroError('setup: an answer is not valid:', { details: problems });
}

/** The arguments of `mergeExisting` for the file at the project's settings path; an invalid file is marked and counts as absent. */
function withExisting(detection, ctx) {
  let existing = null;
  let marked = detection;
  try {
    existing = readSettingsFile(ctx.settingsPath);
  } catch (err) {
    if (!(err instanceof RetroError)) throw err;
    marked = { ...detection, existing: 'invalid', existingProblems: err.details.length ? err.details : [err.message] };
  }
  const trackedDirs = trackedDirsOf(detection.trackedFiles);
  return [marked, existing, { isTrackedDir: (d) => trackedDirs.has(d), globMatches: (g) => expandGlob(ctx.mainTree, g).length > 0 }];
}

/** `session-retro setup`: returns the exit code. `io` carries cwd, env and the writers. */
export function setupCommand(args, io) {
  const a = parseSetupArgs(args);
  if (a.help) {
    io.out(SETUP_USAGE);
    return 0;
  }
  const ctx = projectContext(io.cwd, io.env);
  const detection = collect(ctx);
  checkAnswers(a, trackedDirsOf(detection.trackedFiles));
  const merged = mergeExisting(...withExisting(detection, ctx));
  const result = applyAnswers(merged, a);
  const validation = validateSettings({ version: SETTINGS_VERSION, ...result.settings });
  if (validation.length) throw new RetroError('setup: the settings are not valid:', { details: validation.map((e) => `${e.path}: ${e.message}`) });

  if (a.json) {
    io.out(JSON.stringify({ settings: { version: SETTINGS_VERSION, ...result.settings }, effective: result.effective, settingsFile: ctx.settingsPath, existing: result.existing, ...(result.existing === 'invalid' ? { existingProblems: result.existingProblems } : {}), dropped: result.dropped, unsure: result.unsure }, null, 2));
    return 0;
  }
  if (a.print) {
    describeDetection(result, { settingsFile: ctx.settingsPath }).forEach(io.out);
    return 0;
  }
  mkdirSync(ctx.mainTree, { recursive: true });
  writeFileSync(ctx.settingsPath, settingsFileText(result.settings));
  describeDetection(result, { wrote: `${ctx.settingsPath}${result.existing === 'valid' ? ' (updated the file that was there)' : result.existing === 'invalid' ? ' (replaced the invalid file that was there)' : ''}`, settingsFile: ctx.settingsPath }).forEach(io.out);
  return 0;
}
