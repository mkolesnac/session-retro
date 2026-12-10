#!/usr/bin/env node
/**
 * The lanes of the maintainer's `/implement` (.claude/commands/implement.md): which of a
 * session's items share a lane, which lane the session builds and which agents build, and
 * the order the lanes land in. A repository tool, not a plugin command.
 *
 *   node plugins/session-retro/tests/lanes.mjs <items.json> [--json]
 *
 * `items.json` is a list of `{ id, slug, files, after }`: the files each item will change
 * or create (repository-relative), and the ids of the items it builds on.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A session's items sorted into lanes, by fixed rules. Each item is
 * `{ id, slug?, files: [paths], after?: [ids] }`.
 *
 * - Items that change the same file share a lane; an item goes in the lane of every item
 *   it builds on, after it. Every other item has a lane of its own.
 * - One lane: the session builds it. More: the session builds the lane with the most files
 *   (then the most items, then the first), and agents build the rest.
 * - The lanes land one at a time, in the order of their first item in the list.
 *
 * Returns the lanes in landing order: `{ name, land, builder, items, files }`, where
 * `name` (the worktree's) is the first item's slug, `item-<id>` without one.
 */
export function lanes(items) {
  const ids = items.map((item) => String(item.id));
  if (!ids.length) throw new Error('no items');
  if (new Set(ids).size !== ids.length) throw new Error('two items share an id');
  const byId = new Map(items.map((item) => [String(item.id), item]));
  const parent = new Map(ids.map((id) => [id, id]));
  const find = (id) => {
    while (parent.get(id) !== id) id = parent.get(id);
    return id;
  };
  const merge = (a, b) => parent.set(find(a), find(b));
  const clean = (file) => file.replace(/^\.\//, '');
  const owner = new Map();
  for (const item of items) {
    const id = String(item.id);
    if (!item.files?.length) throw new Error(`item ${id} names no file`);
    for (const dep of (item.after ?? []).map(String)) {
      if (!byId.has(dep)) throw new Error(`item ${id} builds on ${dep}, which is not among the items: hold ${id} back until ${dep} is done`);
      merge(id, dep);
    }
    for (const file of item.files.map(clean)) {
      if (owner.has(file)) merge(id, owner.get(file));
      else owner.set(file, id);
    }
  }

  const groups = new Map();
  for (const id of ids) groups.set(find(id), [...(groups.get(find(id)) ?? []), id]);

  const taken = new Set();
  const result = [...groups.values()].map((members) => {
    const order = [];
    const left = [...members];
    while (left.length) {
      const next = left.findIndex((id) => (byId.get(id).after ?? []).map(String).every((dep) => order.includes(dep)));
      if (next < 0) throw new Error(`items ${left.join(', ')} build on each other in a circle`);
      order.push(...left.splice(next, 1));
    }
    const first = byId.get(order[0]);
    let name = String(first.slug ?? `item-${first.id}`).toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '') || `item-${first.id}`;
    for (let n = 2; taken.has(name); n++) name = `${name.replace(/-\d+$/, '')}-${n}`;
    taken.add(name);
    return {
      name,
      items: order,
      files: [...new Set(order.flatMap((id) => byId.get(id).files.map(clean)))],
      firstIndex: Math.min(...members.map((id) => ids.indexOf(id))),
    };
  });

  const session = [...result].sort(
    (a, b) => b.files.length - a.files.length || b.items.length - a.items.length || a.firstIndex - b.firstIndex,
  )[0];
  return result
    .sort((a, b) => a.firstIndex - b.firstIndex)
    .map(({ firstIndex, ...lane }, i) => ({
      ...lane,
      land: i + 1,
      builder: lane.name === session.name ? 'session' : 'agent',
    }));
}

function main(argv) {
  const file = argv.find((a) => a !== '--json');
  if (!file) {
    console.error('usage: node plugins/session-retro/tests/lanes.mjs <items.json> [--json]');
    return 2;
  }
  const result = lanes(JSON.parse(readFileSync(resolve(process.cwd(), file), 'utf8')));
  if (argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  for (const lane of result) {
    console.log(
      `land ${lane.land}: ${lane.name}, built by ${lane.builder === 'session' ? 'this session' : 'an agent'}, items ${lane.items.join(', ')}`,
    );
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
