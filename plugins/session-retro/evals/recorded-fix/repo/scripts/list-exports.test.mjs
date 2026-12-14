import assert from 'node:assert/strict';
import { test } from 'node:test';

import { trailRefs } from './list-exports.mjs';

test('lists the trails, sorted, and nothing else in the folder', () => {
  assert.deepEqual(trailRefs(['PN-21.gpx', 'notes.txt', 'PN-07.gpx']), ['PN-07', 'PN-21']);
});
