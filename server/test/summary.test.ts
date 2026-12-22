import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { Firestore } from '@google-cloud/firestore';
import { createEntry, type Card } from 'daily-karte';
import { dailyEntryLimit } from '../src/contracts.ts';
import { dayFor, summaryFor } from '../src/domain/index.ts';
import { FirestoreJournal, MemoryJournal } from '../src/store/index.ts';

const card: Card = { id: 'walk', name: 'Walk', icon: 'book', color: 'sage', duration: null };
const day = dayFor('2026-10-25');
function entry(end: number, duration: number | null) {
  return createEntry(card, { now: day.until, end, duration, note: '测'.repeat(500) });
}
const point = entry(day.from, null);
const fullDay = Array.from({ length: dailyEntryLimit }, (_, i) =>
  i === 0 ? point : entry(day.until - i, i % 3 === 0 ? null : i));
const outside = [entry(day.from - 1, 60), entry(day.until, 30)];
const extra = entry(day.from + 1, null);

test('Firebase includes the collection index for bounded daily counts and sums.', () => {
  // The emulator accepts this aggregation even when the deployed index is missing.
  const config = new URL('../../firebase.json', import.meta.url);
  const { firestore } = JSON.parse(readFileSync(config, 'utf8'));
  const { indexes } = JSON.parse(readFileSync(new URL(firestore.indexes, config), 'utf8'));
  assert.ok(indexes.some((index: { collectionGroup: string; queryScope: string; fields: unknown[] }) =>
    index.collectionGroup === 'entries' && index.queryScope === 'COLLECTION'
    && isDeepStrictEqual(index.fields, [
      { fieldPath: 'end', order: 'ASCENDING' },
      { fieldPath: 'duration', order: 'ASCENDING' },
    ])));
});

test('Memory summaries count point events, match the core and reject partial totals.', async () => {
  const store = new MemoryJournal({
    alice: { cards: [card], entries: [...outside, ...fullDay] },
    bob: { cards: [card], entries: [point] },
    overflow: { cards: [card], entries: [...fullDay, extra] },
  });
  assert.deepEqual(await store.summary('empty', day), { count: 0, totalMinutes: 0 });
  assert.deepEqual(await store.summary('bob', day), { count: 1, totalMinutes: 0 });
  assert.deepEqual(await store.summary('alice', day), summaryFor(day, fullDay));
  await assert.rejects(store.summary('overflow', day), { code: 'LIMIT_EXCEEDED' });
});

test('Firestore requests only bounded aggregates and rejects impossible totals.', async () => {
  const { AggregateField } = await import('@google-cloud/firestore');
  let result = { count: 1, totalMinutes: 0 };
  const query = {
    collection() { return this; },
    doc() { return this; },
    where() { return this; },
    orderBy() { return this; },
    limit(limit: number) {
      assert.equal(limit, dailyEntryLimit + 1);
      return {
        aggregate(fields: unknown) {
          assert.deepEqual(fields, { count: AggregateField.count(), totalMinutes: AggregateField.sum('duration') });
          return { get: async () => ({ data: () => result }) };
        },
      };
    },
  };
  const store = new FirestoreJournal(query as unknown as Firestore);
  assert.deepEqual(await store.summary('alice', day), result);
  for (result of [{ count: -1, totalMinutes: 0 }, { count: 1, totalMinutes: 1441 }, { count: 1, totalMinutes: NaN }]) {
    await assert.rejects(store.summary('alice', day), { code: 'UNAVAILABLE' });
  }
  result = { count: dailyEntryLimit + 1, totalMinutes: 0 };
  await assert.rejects(store.summary('alice', day), { code: 'LIMIT_EXCEEDED' });
});

const host = process.env.FIRESTORE_EMULATOR_HOST;
const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/.exec(host ?? '');
const local = loopback && Number(loopback[1]) <= 65535;

test('The Firestore emulator counts null durations, isolates accounts and detects the 401st record.', {
  skip: local ? false : 'The test requires an explicit loopback FIRESTORE_EMULATOR_HOST.',
  timeout: 20_000,
}, async () => {
  assert.ok(host && local);
  const { Firestore } = await import('@google-cloud/firestore');
  const db = new Firestore({ projectId: 'demo-daily-karte', host, ssl: false });
  const store = new FirestoreJournal(db);
  const alice = 'summary-' + randomUUID();
  const bob = 'summary-' + randomUUID();
  const rows = (uid: string) => db.collection('users').doc(uid).collection('entries');
  const cleanup = db.batch();
  try {
    assert.deepEqual(await store.summary(alice, day), { count: 0, totalMinutes: 0 });
    const seed = db.batch();
    for (const row of [...fullDay, ...outside]) {
      const ref = rows(alice).doc(row.id);
      seed.create(ref, row);
      cleanup.delete(ref);
    }
    const other = rows(bob).doc(point.id);
    cleanup.delete(other);
    await seed.create(other, point).commit();
    assert.deepEqual(await store.summary(bob, day), { count: 1, totalMinutes: 0 });
    assert.deepEqual(await store.summary(alice, day), summaryFor(day, fullDay));
    const overflow = rows(alice).doc(extra.id);
    cleanup.delete(overflow);
    await overflow.create(extra);
    await assert.rejects(store.summary(alice, day), { code: 'LIMIT_EXCEEDED' });
  } finally {
    try {
      await cleanup.commit();
    } finally {
      await db.terminate();
    }
  }
});
