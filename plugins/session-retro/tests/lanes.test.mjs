/**
 * The lanes of the maintainer's `/implement`: items sharing a file share a lane, an item
 * goes after the item it builds on, the session builds the largest lane, and the lanes
 * land in the order of their first item.
 */
import { describe, expect, test } from 'vitest';

import { lanes } from './lanes.mjs';

const P = 'plugins/session-retro/';
const summary = (result) => result.map((l) => [l.name, l.builder, l.items.join(',')]);

describe('a session’s items sorted into lanes', () => {
  test('items sharing a file share a lane; the others each have one', () => {
    const result = lanes([
      { id: 1, slug: 'first', files: [`${P}lib/config.mjs`] },
      { id: 2, slug: 'tool', files: [`${P}tools/x/x.mjs`] },
      { id: 3, slug: 'third', files: [`./${P}lib/config.mjs`, `${P}docs/settings.md`] },
    ]);
    expect(summary(result)).toEqual([
      ['first', 'session', '1,3'],
      ['tool', 'agent', '2'],
    ]);
    expect(result[0].files).toEqual([`${P}lib/config.mjs`, `${P}docs/settings.md`]);
    expect(result.map((l) => l.land)).toEqual([1, 2]);
  });

  test('an item goes after the item it builds on, in its lane, whatever the list’s order', () => {
    const result = lanes([
      { id: 'b', files: [`${P}docs/b.md`], after: ['a'] },
      { id: 'a', files: [`${P}docs/a.md`] },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].items).toEqual(['a', 'b']);
    expect(result[0].name).toBe('item-a');
    expect(result[0].builder).toBe('session');
  });

  test('the session builds the lane with the most files, then the most items, then the first', () => {
    expect(summary(lanes([
      { id: 1, slug: 'readme', files: ['README.md'] },
      { id: 2, slug: 'two-files', files: [`${P}lib/a.mjs`, `${P}lib/b.mjs`] },
    ]))).toEqual([
      ['readme', 'agent', '1'],
      ['two-files', 'session', '2'],
    ]);
    expect(summary(lanes([
      { id: 1, slug: 'one', files: ['a'] },
      { id: 2, slug: 'two', files: ['b'] },
    ]))).toEqual([
      ['one', 'session', '1'],
      ['two', 'agent', '2'],
    ]);
  });

  test('lane names stay apart', () => {
    const result = lanes([
      { id: 1, slug: 'Same Name', files: ['a'] },
      { id: 2, slug: 'same name', files: ['b'] },
    ]);
    expect(result.map((l) => l.name)).toEqual(['same-name', 'same-name-2']);
  });

  test('refuses what it cannot sort', () => {
    expect(() => lanes([])).toThrow('no items');
    expect(() => lanes([{ id: 1, files: ['a'] }, { id: 1, files: ['b'] }])).toThrow('share an id');
    expect(() => lanes([{ id: 1, files: [] }])).toThrow('names no file');
    expect(() => lanes([{ id: 1, files: ['a'], after: [9] }])).toThrow('hold 1 back until 9');
    expect(() => lanes([
      { id: 1, files: ['a'], after: [2] },
      { id: 2, files: ['b'], after: [1] },
    ])).toThrow('in a circle');
  });
});
