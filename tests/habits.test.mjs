import test from 'node:test';
import assert from 'node:assert/strict';
import { habitRows } from '../dist/habits.js';
import { createEntry, shiftDay } from '../dist/model.js';

const reading = { id: 'book', name: 'Reading', color: 'sage', icon: 'book', duration: null };
const walk = { id: 'walk', name: 'Walk', color: 'blue', icon: 'leaf', duration: 30 };
const daysFrom = monday => Array.from({ length: 7 }, (_, offset) => ({ day: shiftDay(monday, offset) }));
const log = (card, localTime) => createEntry(card, { end: new Date(localTime).getTime() });

test('Habits follow selected card IDs, including renamed cards and records without duration', () => {
  const cards = [{ ...reading, name: 'Read a chapter' }, walk, { ...reading, id: 'another' }];
  const entries = [
    log(reading, '2025-01-01T10:00'),
    log({ ...reading, id: 'oneoff:Reading' }, '2025-01-02T10:00'),
    log(cards[2], '2025-01-03T10:00'),
  ];
  const state = { cards, entries };
  const ids = new Set([walk.id, reading.id, 'missing-card']);
  const days = daysFrom('2024-12-30');
  const before = JSON.stringify(state);
  assert.deepEqual(habitRows(state, ids, days), [
    { card: cards[0], done: new Set(['2025-01-01']) },
    { card: walk, done: new Set() },
  ]);
  assert.equal(JSON.stringify(state), before);
  assert.deepEqual(habitRows(state, new Set(), days), []);
  assert.deepEqual(habitRows({ cards: [], entries }, ids, days), []);
});

test('Habit checks reflect edits, duplicate records, deletion and undo without storing a second log', () => {
  const first = log(reading, '2025-02-04T10:00');
  const second = log(reading, '2025-02-04T20:00');
  const moved = { ...second, end: new Date('2025-02-05T00:01').getTime() };
  const done = entries => habitRows({ cards: [reading], entries }, new Set([reading.id]), daysFrom('2025-02-03'))[0].done;
  assert.deepEqual(done([first, second]), new Set(['2025-02-04']));
  assert.deepEqual(done([first]), new Set(['2025-02-04']));
  assert.deepEqual(done([first, moved]), new Set(['2025-02-04', '2025-02-05']));
  assert.deepEqual(done([moved]), new Set(['2025-02-05']));
  assert.deepEqual(done([]), new Set());
  assert.deepEqual(done([second]), new Set(['2025-02-04']));
});

test('The local end date controls cross-midnight habits on both short and long daylight-saving weeks', () => {
  const zone = process.env.TZ;
  try {
    process.env.TZ = 'Europe/Berlin';
    for (const [monday, sunday] of [['2025-03-24', '2025-03-30'], ['2025-10-20', '2025-10-26']]) {
      const entries = [
        log(walk, `${shiftDay(monday, -1)}T23:59`),
        log(walk, `${monday}T00:00`),
        log(walk, `${shiftDay(monday, 3)}T00:01`),
        log(walk, `${sunday}T23:59`),
        log(walk, `${shiftDay(monday, 7)}T00:00`),
      ];
      const [row] = habitRows({ cards: [walk], entries }, new Set([walk.id]), daysFrom(monday));
      assert.deepEqual(row.done, new Set([monday, shiftDay(monday, 3), sunday]));
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
