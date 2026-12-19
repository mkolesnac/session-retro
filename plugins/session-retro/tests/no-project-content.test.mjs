/**
 * No project content in the repository: the plugin is generic and public, so nothing
 * tracked in this repository — no file, no file name, no commit message — names a
 * project the plugin serves, its domain or its paths.
 *
 * The words are the maintainer's and are kept outside the repository: in a file named
 * by the SESSION_RETRO_FORBIDDEN_TERMS environment variable, or in the value of
 * SESSION_RETRO_FORBIDDEN_TERMS_LIST (the words themselves, which a cloud environment
 * can hold where it holds no file). In a file, one term per line; in the list, one term
 * per line or terms separated by ";". Each is matched case-sensitively as written, or is
 * /pattern/flags for a regular expression; blank lines and lines starting with # are
 * ignored. The file wins where both are set. Without either the repository checks are
 * skipped and say so, unless SESSION_RETRO_LEAK_CHECK is "required" (`npm run
 * leak-check`), where they fail; with the file variable naming a file that does not
 * exist they fail. The push gate (`/land`) runs `npm run leak-check`, so nothing is
 * pushed unchecked. Words that are generic in English but were a served project's
 * subject are checked by the reviewing session, not here.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, test } from 'vitest';

import { PLUGIN_ROOT } from './helpers.mjs';

const TERMS_FILE = process.env.SESSION_RETRO_FORBIDDEN_TERMS || null;
const TERMS_LIST = process.env.SESSION_RETRO_FORBIDDEN_TERMS_LIST || null;
const REQUIRED = process.env.SESSION_RETRO_LEAK_CHECK === 'required';

/** The terms file's text as [label, regex] pairs. */
export function parseTerms(text) {
  const terms = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const re = line.match(/^\/(.+)\/([a-z]*)$/);
    if (re) terms.push([line, new RegExp(re[1], re[2])]);
    else terms.push([line, new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))]);
  }
  return terms;
}

/** Every term found in a text: [{ term, line }]. */
export function findForbidden(text, terms) {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    for (const [term, re] of terms) if (re.test(line)) hits.push({ term, line: i + 1 });
  });
  return hits;
}

/** The list variable's value as a terms file's text: ";" separates terms as a line break does. */
export function listToTermsText(value) {
  return value.split(/\r?\n|;/).join('\n');
}

function loadTerms() {
  if (!TERMS_FILE) {
    const terms = parseTerms(listToTermsText(TERMS_LIST));
    if (!terms.length) throw new Error('SESSION_RETRO_FORBIDDEN_TERMS_LIST holds no term');
    return terms;
  }
  if (!existsSync(TERMS_FILE)) throw new Error(`SESSION_RETRO_FORBIDDEN_TERMS names ${TERMS_FILE}, which does not exist`);
  const terms = parseTerms(readFileSync(TERMS_FILE, 'utf8'));
  if (!terms.length) throw new Error(`${TERMS_FILE} holds no term`);
  return terms;
}

/** The repository's root, or null when the plugin is not inside a git repository (an installed copy). */
function repoRoot() {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: PLUGIN_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

const SKIP_DIRS = new Set(['node_modules', '.git']);

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** Every file the repository tracks (or, outside git, every file under the plugin root). */
function trackedFiles() {
  const root = repoRoot();
  if (!root) return { base: PLUGIN_ROOT, files: walk(PLUGIN_ROOT) };
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  return { base: root, files: listed.map((f) => join(root, f)).filter((f) => existsSync(f)) };
}

describe('no project content in the repository', () => {
  const SAMPLE = parseTerms(['# a comment', '', 'Acme Widgets', 'path/to.thing', '/\\bXQZ\\b/', '/(?<![\\p{L}])Ærø(?![\\p{L}])/u'].join('\n'));

  test('the terms file is parsed: plain terms, regular expressions with flags, comments and blank lines', () => {
    expect(SAMPLE.map(([label]) => label)).toEqual(['Acme Widgets', 'path/to.thing', '/\\bXQZ\\b/', '/(?<![\\p{L}])Ærø(?![\\p{L}])/u']);
    expect(SAMPLE[1][1].test('path/toXthing')).toBe(false); // a plain term's dot is literal
  });

  test('the detector catches each term and passes generic text', () => {
    for (const text of ['made by Acme Widgets', 'see path/to.thing', 'the XQZ office', 'Ærø']) {
      expect(findForbidden(`before\n${text}\nafter`, SAMPLE)).toEqual([expect.objectContaining({ line: 2 })]);
    }
    expect(findForbidden('a notes app for hikers; sha512-abcXQZxyz; Ærøskøbing', SAMPLE)).toEqual([]);
  });

  test('the list variable separates terms by line breaks and by ";"', () => {
    const terms = parseTerms(listToTermsText('Acme Widgets;/\\bXQZ\\b/\npath/to.thing; ;# a comment'));
    expect(terms.map(([label]) => label)).toEqual(['Acme Widgets', '/\\bXQZ\\b/', 'path/to.thing']);
  });

  if (!TERMS_FILE && !TERMS_LIST) {
    if (REQUIRED) {
      test('the word list is set (SESSION_RETRO_FORBIDDEN_TERMS or SESSION_RETRO_FORBIDDEN_TERMS_LIST)', () => {
        throw new Error('the leak check is required, and neither SESSION_RETRO_FORBIDDEN_TERMS nor SESSION_RETRO_FORBIDDEN_TERMS_LIST is set');
      });
    } else {
      test.skip('tracked files and commit messages (set SESSION_RETRO_FORBIDDEN_TERMS or SESSION_RETRO_FORBIDDEN_TERMS_LIST to run)', () => {});
    }
    return;
  }

  test('no tracked file and no file name names a served project', () => {
    const terms = loadTerms();
    const { base, files } = trackedFiles();
    expect(files.length).toBeGreaterThan(10);
    const hits = [];
    for (const file of files) {
      const rel = relative(base, file).split(sep).join('/');
      for (const h of findForbidden(rel, terms)) hits.push(`${rel} (file name): ${h.term}`);
      const buf = readFileSync(file);
      if (buf.includes(0)) continue; // binary
      for (const h of findForbidden(buf.toString('utf8'), terms)) hits.push(`${rel}:${h.line}: ${h.term}`);
    }
    expect(hits).toEqual([]);
  });

  test('no commit message names a served project', () => {
    const terms = loadTerms();
    const root = repoRoot();
    if (!root) return; // an installed copy has no history
    const log = execFileSync('git', ['log', '--all', '--format=%h%x00%B%x1e'], { cwd: root, encoding: 'utf8' });
    const hits = [];
    for (const entry of log.split('\x1e')) {
      const [sha, message = ''] = entry.trim().split('\0');
      if (!sha) continue;
      for (const h of findForbidden(message, terms)) hits.push(`${sha}: ${h.term}`);
    }
    expect(hits).toEqual([]);
  });
});
