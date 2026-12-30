/**
 * The dispatchers of the installed Claude Code plugins: the executables in each
 * plugin's `bin/`, which Claude Code puts on the Bash tool's PATH. A Bash call
 * `<dispatcher> <tool>` runs a plugin's committed tool, so the profiler counts it
 * as one, whichever plugin owns the dispatcher. This plugin's own dispatcher is in cli/,
 * not in bin/ (claude.ai refuses a plugin with a bin/), so its name is always added.
 *
 * Read from Claude Code's own files under ~/.claude/plugins/ ($CLAUDE_CONFIG_DIR/plugins/
 * when Claude Code's configuration folder is moved):
 *   installed_plugins.json   { plugins: { "<plugin>@<marketplace>": [{ installPath, … }] } }
 *   known_marketplaces.json  { "<marketplace>": { source: { source: "directory", … }, installLocation } }
 * A plugin installed from a directory marketplace runs in place: its root is the
 * marketplace's `source` for that plugin (read from the marketplace's
 * `.claude-plugin/marketplace.json`). Any other plugin runs from its `installPath`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { claudeConfigDir } from './projectRoot.mjs';

/** This plugin's own dispatcher (cli/session-retro). */
const OWN = 'session-retro';

/**
 * The plugin roots: [{ name, marketplace, root }]. `readMarketplace(installLocation)`
 * returns a marketplace's parsed marketplace.json, or null.
 */
export function pluginRoots({ installed, known = {}, readMarketplace = () => null }) {
  const out = [];
  for (const [key, entries] of Object.entries(installed?.plugins ?? {})) {
    const at = key.lastIndexOf('@');
    const name = at > 0 ? key.slice(0, at) : key;
    const marketplace = at > 0 ? key.slice(at + 1) : '';
    const entry = Array.isArray(entries) ? (entries.find((e) => e?.scope === 'user') ?? entries[0]) : null;
    if (!entry) continue;
    let root = entry.installPath ?? null;
    const m = known[marketplace];
    if (m?.source?.source === 'directory' && m.installLocation) {
      const listed = readMarketplace(m.installLocation)?.plugins?.find((p) => p?.name === name);
      if (typeof listed?.source === 'string') root = resolve(m.installLocation, listed.source);
    }
    if (root) out.push({ name, marketplace, root });
  }
  return out;
}

/** The sorted, distinct dispatcher names of the given roots; `listBin(root)` returns the executables' names. */
export function dispatcherNames(roots, listBin) {
  const names = new Set();
  for (const r of roots) for (const n of listBin(r.root)) names.add(n);
  return [...names].sort();
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** The names of the executable files directly inside `<root>/bin`. */
export function executablesIn(root) {
  const dir = join(root, 'bin');
  try {
    return readdirSync(dir)
      .filter((n) => {
        try {
          const st = statSync(join(dir, n));
          return st.isFile() && (st.mode & 0o111) !== 0;
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

/** This plugin's dispatcher and every installed plugin's; only this one's when Claude Code's plugin files are absent. */
export function installedDispatchers(configDir = claudeConfigDir()) {
  const dir = join(configDir, 'plugins');
  const installed = readJson(join(dir, 'installed_plugins.json'));
  if (!installed) return [OWN];
  const known = readJson(join(dir, 'known_marketplaces.json')) ?? {};
  const roots = pluginRoots({
    installed,
    known,
    readMarketplace: (location) => readJson(join(location, '.claude-plugin', 'marketplace.json')),
  });
  return [...new Set([...dispatcherNames(roots, executablesIn), OWN])].sort();
}
