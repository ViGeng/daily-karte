import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Firestore } from '@google-cloud/firestore';
import { takeRequest } from '../src/policy/quota.ts';

const now = 123 * 60_000;

test('Invalid account paths, limits and timestamps cannot reach the database.', async () => {
  const db = {} as Firestore;
  for (const uid of ['a/b/c', '__users__', '', '../other']) {
    await assert.rejects(takeRequest(db, uid, 10), { code: 'INVALID_INPUT' });
  }
  for (const limit of [0, -1, 0.5, 1_000_001, Infinity]) {
    await assert.rejects(takeRequest(db, 'fixture', limit), { code: 'INVALID_INPUT' });
  }
  for (const time of [-1, 1.1, NaN]) {
    await assert.rejects(takeRequest(db, 'fixture', 5, time), { code: 'INVALID_INPUT' });
  }
});

test('The quota retries contention but never grants a request on a storage failure.', async () => {
  const claimed: string[] = [];
  const errors = [10, 6, 0, 7];
  const db = {
    collection() { return this; },
    doc(id: string) {
      if (id !== 'fixture') claimed.push(id);
      return this;
    },
    where() { return this; },
    orderBy() { return this; },
    limit(count: number) { assert.equal(count, 1); return this; },
    select() { return this; },
    async get() { return { docs: errors.length > 2 ? [] : [{ id: '123-999999' }] }; },
    async create() {
      const code = errors.shift();
      if (code) throw Object.assign(new Error('Internal detail'), { code });
    },
  } as unknown as Firestore;
  assert.equal(await takeRequest(db, 'fixture', 5, now), true);
  assert.deepEqual(claimed, ['123-999999', '123-999999', '123-999998']);
  await assert.rejects(takeRequest(db, 'fixture', 5, now), { code: 'UNAVAILABLE', message: 'UNAVAILABLE' });
  assert.equal(errors.length, 0);
});

const host = process.env.FIRESTORE_EMULATOR_HOST;
const loopback = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(host ?? '');
test('Two Firestore clients share immutable slots per owner and minute.', {
  skip: loopback && Number(loopback[1]) <= 65535 ? false : 'The test requires the local Firestore emulator.',
  timeout: 20_000,
}, async t => {
  assert.ok(host && loopback);
  const options = { projectId: 'demo-daily-karte', host, ssl: false };
  const db = new Firestore(options);
  const replica = new Firestore(options);
  const first = randomUUID();
  const second = randomUUID();
  const usage = (uid: string) => db.collection('users').doc(uid).collection('mcpUsage');
  t.after(async () => {
    try {
      for (const uid of [first, second]) await db.recursiveDelete(usage(uid));
    } finally {
      await Promise.all([db.terminate(), replica.terminate()]);
    }
  });

  const attempts = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    takeRequest(i % 2 ? replica : db, first, 4, now)));
  assert.equal(attempts.filter(Boolean).length, 4);
  const receipts = (await usage(first).get()).docs;
  assert.deepEqual(receipts.map(row => row.id), ['123-999996', '123-999997', '123-999998', '123-999999']);
  for (const row of receipts) assert.deepEqual(row.data(), {});
  assert.equal(await takeRequest(replica, first, 4, now + 59_999), false);
  assert.equal(await takeRequest(replica, second, 1, now), true);
  assert.equal(await takeRequest(db, second, 1, now), false);
  assert.equal(await takeRequest(db, first, 1, now + 60_000), true);
  assert.equal(await takeRequest(replica, first, 1, now + 60_000), false);
  assert.equal(await takeRequest(db, first, 4, now), false);
  const after = (await usage(first).get()).docs;
  assert.equal(after.length, 5);
  assert.equal(after[4].id, '124-999999');
  for (const [i, row] of receipts.entries()) assert.ok(row.updateTime.isEqual(after[i].updateTime));
});
