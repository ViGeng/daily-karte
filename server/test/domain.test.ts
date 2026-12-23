import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createEntry } from 'daily-karte';
import type { Card, Entry } from 'daily-karte';
import { ServiceError } from '../src/contracts.ts';
import type { Capture, Change, Day, Failure, Receipt } from '../src/contracts.ts';
import { calendarDays, captureDay, dayFor, periodSummary, prepareActivity, summaryFor } from '../src/domain/index.ts';

const minute = 60_000;
const now = Date.parse('2026-12-21T12:00:00+01:00');
const card: Card = { id: 'reading', name: 'Reading', icon: 'book', color: 'lavender', duration: 30 };
const input: Capture = { operationId: 'op_1', cardId: card.id };

function record(id: string, end: number, duration: number | null = 10, snapshot = card): Entry {
  return { ...createEntry(snapshot, { now: end, end, duration, note: 'Private history' }), id };
}

function fails(code: Failure, operation: () => unknown) {
  assert.throws(operation, error =>
    error instanceof ServiceError && error.code === code && error.message === code);
}

test('A fixed clock and identity reproduce the same card snapshot and default duration.', () => {
  const prepare = () => prepareActivity(input, card, [], now, 'new');
  const change = prepare();
  assert.deepEqual(change, {
    entry: {
      id: 'new', cardId: 'reading', name: 'Reading', icon: 'book', color: 'lavender',
      start: now - 30 * minute, end: now, duration: 30, note: '', estimated: true, createdAt: now,
    },
    before: [],
  });
  assert.deepEqual(prepare(), change);
  assert.deepEqual(captureDay(input, now), dayFor('2026-12-21'));
  fails('CONFLICT', () => prepareActivity(input, card, [change.entry], now, 'new'));
  fails('NOT_FOUND', () => prepareActivity({ ...input, cardId: 'unknown' }, card, [], now, 'new'));
});

test('An explicit duration overrides the default and null keeps the start unknown.', () => {
  for (const durationMinutes of [null, 1, 25, 1440]) {
    const note = 'a'.repeat(500);
    const { entry } = prepareActivity({ ...input, durationMinutes, note }, card, [], now, 'new');
    assert.equal(entry.duration, durationMinutes);
    assert.equal(entry.start, durationMinutes === null ? null : now - durationMinutes * minute);
    assert.equal(entry.note, note);
  }
  const { entry } = prepareActivity(input, { ...card, duration: null }, [], now, 'new');
  assert.equal(entry.duration, null);
  assert.equal(entry.start, null);
});

test('Both entry points reject malformed captures before any write.', () => {
  for (const field of ['operationId', 'cardId']) {
    for (const id of ['', 'a'.repeat(129), 'a/b', 'a.b', 'ümlaut', '__reserved__', 'a\n', 42]) {
      fails('INVALID_INPUT', () => captureDay({ ...input, [field]: id }, now));
    }
  }
  const maxId = 'a_'.repeat(64);
  assert.equal(prepareActivity({ operationId: maxId, cardId: maxId },
    { ...card, id: maxId }, [], now, maxId).entry.id, maxId);
  for (const patch of [
    { note: 'b'.repeat(501) }, { note: null }, { endTime: null }, { unexpected: true },
    ...[0, -1, 1.5, 1441, NaN, Infinity, '25'].map(durationMinutes => ({ durationMinutes })),
  ]) {
    const malformed = { ...input, ...patch } as Capture;
    fails('INVALID_INPUT', () => captureDay(malformed, now));
    fails('INVALID_INPUT', () => prepareActivity(malformed, card, [], now, 'new'));
  }
  fails('INVALID_INPUT', () => prepareActivity(input, card, [], now, 'unsafe/id'));
});

test('The domain rejects malformed cards, invalid history and duplicate entry IDs.', () => {
  for (const patch of [{ unknown: true }, { name: '' }, { duration: 0 }, { icon: 'no-such-icon' }]) {
    fails('INVALID_INPUT', () => prepareActivity(input, { ...card, ...patch }, [], now, 'new'));
  }
  const original = record('old', now - minute);
  const day = dayFor('2026-12-21');
  for (const entries of [
    [original, original],
    ...[{ unknown: true }, { start: now }, { note: 'x'.repeat(501) }, { cardId: '../card' }]
      .map(patch => [{ ...original, ...patch }]),
  ]) {
    fails('INVALID_INPUT', () => prepareActivity(input, card, entries, now, 'new'));
    fails('INVALID_INPUT', () => summaryFor(day, entries));
  }
  fails('INVALID_INPUT', () => summaryFor({ ...day, until: day.until + 1 }, []));
});

test('A Web one-time label belongs to history and cannot identify a document or an operation.', () => {
  const name = 'Train / bus';
  const label = 'oneoff:' + name;
  const history = [{ ...record('train', now), name, cardId: label }];
  const day = dayFor('2026-12-21');
  assert.deepEqual(summaryFor(day, history), { count: 1, totalMinutes: 10 });
  assert.deepEqual(prepareActivity(input, card, history, now, 'new', 'append').before, []);
  fails('INVALID_INPUT', () => summaryFor(day, [{ ...history[0], cardId: 'oneoff:other' }]));
  fails('INVALID_INPUT', () => summaryFor(day, [{ ...history[0], id: label }]));
  fails('INVALID_INPUT', () => captureDay({ ...input, operationId: label }, now));
  fails('INVALID_INPUT', () => captureDay({ ...input, cardId: label }, now));
});

test('Local midnight bounds span both Berlin clock changes and validate calendar dates.', () => {
  for (const [date, from, until] of [
    ['2026-03-29', '2026-03-28T23:00:00Z', '2026-03-29T22:00:00Z'],
    ['2026-10-25', '2026-10-24T22:00:00Z', '2026-10-25T23:00:00Z'],
    ['2024-02-29', '2024-02-28T23:00:00Z', '2024-02-29T23:00:00Z'],
    ['2026-12-31', '2026-12-30T23:00:00Z', '2026-12-31T23:00:00Z'],
  ]) {
    assert.deepEqual(dayFor(date), { date, from: Date.parse(from), until: Date.parse(until) });
  }
  for (const date of ['2026-02-29', '2026-04-31', '2026-13-01', '2026-1-01', '2026-01-01Z']) {
    fails('INVALID_INPUT', () => dayFor(date));
  }
});

test('A calendar week runs from Monday to Sunday even when the year changes.', () => {
  const expected = [
    '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03',
  ].map(dayFor);
  for (const { date } of expected) assert.deepEqual(calendarDays('week', date), expected);
});

test('Calendar months include every local day and stop at the actual month end.', () => {
  for (const [anchor, length] of [
    ['2024-02-29', 29], ['2026-02-01', 28], ['2026-04-30', 30], ['2026-12-18', 31],
  ] as const) {
    const expected = Array.from({ length }, (_, i) =>
      dayFor(anchor.slice(0, 8) + String(i + 1).padStart(2, '0')));
    assert.deepEqual(calendarDays('month', anchor), expected);
  }
});

test('Weeks and months remain contiguous across both Berlin daylight saving changes.', () => {
  for (const [date, hours] of [['2026-03-29', 23], ['2026-10-25', 25]] as const) {
    for (const period of ['week', 'month'] as const) {
      const days = calendarDays(period, date);
      assert.equal(days.length, period === 'week' ? 7 : 31);
      assert.ok(days.some(day => day.date === date));
      for (const [i, day] of days.entries()) {
        assert.equal(day.until - day.from, (day.date === date ? hours : 24) * 60 * minute);
        if (i > 0) assert.equal(day.from, days[i - 1].until);
      }
    }
  }
});

test('Calendar queries reject invalid periods, invalid anchors and weeks outside four-digit years.', () => {
  for (const period of ['week', 'month'] as const) {
    for (const date of ['2026-02-29', '2026-04-31', '2026-03', '2026-01-01T00:00:00Z', '10000-01-01']) {
      fails('INVALID_INPUT', () => calendarDays(period, date));
    }
  }
  for (const date of ['0000-01-01', '9999-12-31']) {
    fails('INVALID_INPUT', () => calendarDays('week', date));
  }
  fails('INVALID_INPUT', () => calendarDays('year' as 'week', '2026-12-21'));
});

test('A weekly report preserves local date order and empty days when the second read finishes first.', async () => {
  const days = calendarDays('week', '2027-01-01');
  let active = 0;
  let peak = 0;
  const reads: string[] = [];
  const journal = {
    async summary(uid: string, day: Day) {
      assert.equal(uid, 'alice');
      reads.push(day.date);
      peak = Math.max(peak, ++active);
      if (reads.length % 2) await new Promise(resolve => setImmediate(resolve));
      active--;
      const count = day.date === '2026-12-28' ? 2 : day.date === '2027-01-03' ? 1 : 0;
      return { count, totalMinutes: count * 15, privateData: 'excluded' };
    },
  };
  assert.deepEqual(await periodSummary(journal, 'alice', 'week', days), {
    period: 'week', from: '2026-12-28', through: '2027-01-03', count: 3, totalMinutes: 45,
    days: days.map(({ date }, i) => ({
      date, count: i === 0 ? 2 : i === 6 ? 1 : 0, totalMinutes: i === 0 ? 30 : i === 6 ? 15 : 0,
    })),
  });
  assert.deepEqual(reads, days.map(day => day.date));
  assert.equal(peak, 2);
});

test('A full month can exceed the daily cap but an incomplete or altered calendar never reaches storage.', async () => {
  const days = calendarDays('month', '2026-10-25');
  let reads = 0;
  const journal = { async summary() { reads++; return { count: 400, totalMinutes: 0 }; } };
  for (const invalid of [[], days.slice(1), [...days].reverse(), [{ ...days[0], from: 0 }, ...days.slice(1)]]) {
    await assert.rejects(periodSummary(journal, 'alice', 'month', invalid), { code: 'INVALID_INPUT' });
  }
  assert.equal(reads, 0);
  const report = await periodSummary(journal, 'alice', 'month', days);
  assert.equal(reads, 31);
  assert.deepEqual(report, {
    period: 'month', from: '2026-10-01', through: '2026-10-31', count: 12400, totalMinutes: 0,
    days: days.map(({ date }) => ({ date, count: 400, totalMinutes: 0 })),
  });
});

test('Cancellation stops further reads and suppresses a report even during the last batch.', async () => {
  const days = calendarDays('week', '2026-03-29');
  for (const stopAt of [0, 1, 2, 7]) {
    const controller = new AbortController();
    let reads = 0;
    if (stopAt === 0) controller.abort();
    const journal = {
      async summary() {
        if (++reads === stopAt) controller.abort();
        return { count: 1, totalMinutes: 20 };
      },
    };
    await assert.rejects(periodSummary(journal, 'alice', 'week', days, controller.signal), { code: 'DENIED' });
    assert.equal(reads, stopAt);
  }
});

test('A failed day rejects the entire report and prevents the next batch from starting.', async () => {
  const days = calendarDays('month', '2024-02-29');
  const failure = new ServiceError('LIMIT_EXCEEDED');
  let reads = 0;
  const journal = {
    async summary() {
      if (++reads === 4) throw failure;
      return { count: 1, totalMinutes: 5 };
    },
  };
  await assert.rejects(periodSummary(journal, 'alice', 'month', days), error => error === failure);
  assert.equal(reads, 4);
});

test('The UTC offset selects the correct occurrence of a repeated local time.', () => {
  for (const [endTime, instant] of [
    ['2026-10-25T02:30:00+02:00', '2026-10-25T00:30:00Z'],
    ['2026-10-25T02:30:00+01:00', '2026-10-25T01:30:00Z'],
    ['2026-03-29T03:00:00.123+02:00', '2026-03-29T01:00:00.123Z'],
    ['2026-12-21T00:00+01:00', '2026-12-20T23:00:00Z'],
    ['2026-12-21T12:00:00.000000+01:00', '2026-12-21T11:00:00Z'],
    ['2026-12-21T12:00:00+01:00', '2026-12-21T11:00:00Z'],
  ]) {
    const args = { ...input, endTime };
    assert.deepEqual(captureDay(args, now), dayFor(endTime.slice(0, 10)));
    const { entry } = prepareActivity(args, card, [], now, 'new');
    assert.equal(entry.end, Date.parse(instant));
    assert.equal(entry.createdAt, now);
  }
});

test('Invalid clocks, future instants, missing offsets and nonexistent local times are rejected.', () => {
  for (const clock of [NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER]) {
    fails('INVALID_INPUT', () => captureDay(input, clock));
  }
  for (const endTime of [
    '2026-12-21T12:00:00.000001+01:00', '1850-01-01T10:00:00+00:53',
    '2026-12-21T12:00:00.001+01:00', '2026-12-21', '2026-12-21T10:00:00',
    '2026-12-20T10:00:00Z', '2026-06-01T10:00:00+01:00', '2026-12-20T10:00:00+02:00',
    '2026-03-29T02:30:00+01:00', '2026-03-29T02:30:00+02:00',
    '2026-04-31T12:00:00+02:00', '2026-02-29T10:00:00+01:00', '2026-12-20T24:00:00+01:00',
  ]) {
    fails('INVALID_INPUT', () => captureDay({ ...input, endTime }, now));
  }
});

test('Summaries use the ending date and count unknown durations without adding minutes.', () => {
  const day = dayFor('2026-03-29');
  const records = [
    record('before', day.from - 1), record('midnight', day.from, 45),
    record('next', day.until), record('late', day.until - 1, null),
  ];
  assert.deepEqual(summaryFor(day, records), { count: 2, totalMinutes: 45 });
  assert.deepEqual(summaryFor(day, []), { count: 0, totalMinutes: 0 });
  const { before } = prepareActivity(input, card, [records[0]], day.from, 'new');
  assert.deepEqual(before, []);
});

test('A five-minute gap merges but six minutes or a different snapshot keep records separate.', () => {
  const previous = record('previous', now - 35 * minute);
  const prepare = (entries: Entry[]) => prepareActivity(input, card, entries, now, 'new');
  const change = prepare([previous]);
  assert.deepEqual(change.before, [previous]);
  assert.equal(change.entry.duration, 45);
  assert.equal(change.entry.start, previous.start);
  assert.deepEqual(prepare([record('earlier', now - 36 * minute)]).before, []);
  assert.deepEqual(prepare([{ ...previous, name: 'Old name' }]).before, []);
  assert.deepEqual(prepare([previous, record('between', now - 33 * minute, null)]).before, []);
  const other = record('other', now - 32 * minute, 2, { ...card, id: 'coffee' });
  assert.deepEqual(prepare([other, previous]).before, []);
});

test('Hosted capture appends adjacent intervals but rejects overlaps with the same card.', () => {
  const append = (entries: Entry[]) => prepareActivity(input, card, entries, now, 'new', 'append');
  const adjacent = record('adjacent', now - 30 * minute);
  const overlapping = record('overlap', now - 30 * minute + 1);
  const other = { ...overlapping, cardId: 'other' };
  const event = record('event', now - minute, null);
  assert.deepEqual(append([adjacent, other, event]), append([]));
  fails('ACTIVITY_OVERLAP', () => append([overlapping]));
});

test('Both modes check IDs across days and keep merged snapshots in approval order.', () => {
  const previousDay = record('new', dayFor('2026-12-21').from - 1);
  for (const mode of ['append', 'merge'] as const) {
    fails('CONFLICT', () => prepareActivity(input, card, [previousDay], now, 'new', mode));
  }
  const earlier = record('earlier', now - 40 * minute);
  const later = record('later', now - 30 * minute);
  const change = prepareActivity(input, card, [earlier, later], now, 'new');
  assert.deepEqual(change.before, [later, earlier]);
});

test('Summaries include all 400 activities on the ending day and reject a partial total.', () => {
  const day = dayFor('2026-12-21');
  const history = Array.from({ length: 400 }, (_, i) => record(`old_${i}`, now - 35 * minute));
  const mixed = [...history, record('outside', day.from - 1)];
  assert.deepEqual(summaryFor(day, mixed), { count: 400, totalMinutes: 4000 });
  const full = [...history, record('one_more', now - 35 * minute)];
  fails('LIMIT_EXCEEDED', () => summaryFor(day, full));
  assert.equal(prepareActivity(input, card, history, now, 'new').before.length, 400);
});

test('A simulated journal rejects missing or stale approval and returns only a receipt.', () => {
  const previous = record('previous', now - 35 * minute);
  const entries = [{ ...previous }];
  const prepare = () => prepareActivity({ ...input, note: 'New note' }, card, entries, now, 'new');
  function commit(approved?: Change): Receipt {
    const change = prepare();
    if (change.before.length && !isDeepStrictEqual(approved, change)) {
      throw new ServiceError('APPROVAL_REQUIRED');
    }
    entries.splice(0, entries.length, change.entry);
    return { entryId: change.entry.id, merged: change.before.length > 0 };
  }

  const reviewed = prepare();
  fails('APPROVAL_REQUIRED', () => commit());
  assert.deepEqual(entries, [previous]);
  entries[0].note = 'Edited history';
  fails('APPROVAL_REQUIRED', () => commit(reviewed));
  assert.deepEqual(entries, [{ ...previous, note: 'Edited history' }]);
  assert.deepEqual(reviewed.before, [previous]);
  assert.deepEqual(commit(prepare()), { entryId: 'new', merged: true });
  assert.equal(entries[0].note, 'Edited history\nNew note');
});
