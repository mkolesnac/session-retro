/**
 * A small glob matcher, no dependency. A pattern is a relative path whose
 * segments may use `*` (any characters within one segment), `?` (one character
 * within a segment) and `**` as a whole segment (any number of folders,
 * including none). Everything else is literal.
 *
 * `globToRegExp` and `matchGlob` are pure. `expandGlob` finds the files a
 * pattern matches under a root by walking only the folders the pattern can
 * reach, and never enters `node_modules`, `.git` or `.claude/worktrees`.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const escapeRe = (s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');

/** One segment (no `/`, not `**`) as a regular expression source. */
function segmentSource(segment) {
  let out = '';
  for (const ch of segment) out += ch === '*' ? '[^/]*' : ch === '?' ? '[^/]' : escapeRe(ch);
  return out;
}

/** A whole pattern as an anchored regular expression over a `/`-separated relative path. */
export function globToRegExp(pattern) {
  const segments = pattern.replace(/^\.\//, '').split('/').filter((s) => s !== '');
  let source = '';
  segments.forEach((seg, i) => {
    const last = i === segments.length - 1;
    if (seg === '**') source += last ? '.*' : '(?:[^/]+/)*';
    else source += segmentSource(seg) + (last ? '' : '/');
  });
  return new RegExp(`^${source}$`);
}

/** Whether a relative path (`/`-separated) matches a pattern. */
export function matchGlob(pattern, path) {
  return globToRegExp(pattern).test(path.replace(/^\.\//, ''));
}

/** The literal folder a pattern starts in (its segments before the first wildcard one). */
export function literalPrefix(pattern) {
  const out = [];
  for (const seg of pattern.split('/')) {
    if (/[*?]/.test(seg)) break;
    out.push(seg);
  }
  // A pattern with no wildcard names a file: its prefix is the folder around it.
  return out.length === pattern.split('/').length ? out.slice(0, -1).join('/') : out.join('/');
}

const SKIP_NAMES = new Set(['node_modules', '.git']);

/**
 * The files under `root` that match `pattern`, as sorted relative paths.
 * `fs.readdir(dir)` returns `[{ name, isDirectory, isFile }]` and may be replaced in tests.
 */
export function expandGlob(root, pattern, { readdir = defaultReaddir } = {}) {
  const segments = pattern.replace(/^\.\//, '').split('/').filter((s) => s !== '');
  const found = new Set();
  const walk = (rel, i) => {
    if (i === segments.length) return;
    const seg = segments[i];
    const last = i === segments.length - 1;
    const entries = readdir(join(root, rel));
    if (seg === '**') {
      if (last) {
        for (const e of entries) if (e.isFile) found.add(rel ? `${rel}/${e.name}` : e.name);
      } else {
        walk(rel, i + 1);
      }
      for (const e of entries) {
        const child = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory && !SKIP_NAMES.has(e.name) && child !== '.claude/worktrees') walk(child, i);
      }
      return;
    }
    const re = new RegExp(`^${segmentSource(seg)}$`);
    for (const e of entries) {
      if (!re.test(e.name)) continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (last) {
        if (e.isFile) found.add(child);
      } else if (e.isDirectory && !SKIP_NAMES.has(e.name)) walk(child, i + 1);
    }
  };
  walk('', 0);
  return [...found].sort();
}

function defaultReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, isDirectory: e.isDirectory(), isFile: e.isFile() }));
  } catch {
    return [];
  }
}
