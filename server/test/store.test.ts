import assert from 'node:assert/strict';
import test from 'node:test';
import { saveActivity } from 'daily-karte';
import type { Card, Entry } from 'daily-karte';
import { ServiceError } from '../src/contracts.ts';
import type { Write } from '../src/contracts.ts';
import { MemoryJournal } from '../src/store/index.ts';

const card: Card = { id: 'reading', name: 'Reading', icon: 'book', color: 'sage', duration: 10 };
const from = Date.UTC(2026, 11, 20);
const day = { date: '2026-12-20', from, until: from + 86_400_000 };
const noon = from + 43_200_000;

function entry(id: string, end = noon): Entry {
  return {
    ...card, id, cardId: card.id, start: end - 600_000, end, note: id, estimated: true, createdAt: end,
  };
}

function journal(entries: Entry[] = []) {
  return new MemoryJournal({ alice: { cards: [card], entries }, bob: { cards: [card], entries: [] } });
}

function write(fields: Partial<Write> = {}): Write {
  return {
    uid: 'alice', operationId: 'operation', fingerprint: 'normalized', cardId: card.id, day,
    prepare: () => ({ entry: entry('new'), before: [] }),
    ...fields,
  };
}

test('Parallel requests share one receipt per account and cannot read another account’s activity.', async () => {
  const store = journal();
  let calls = 0;
  const request = write({ prepare: () => ({ entry: entry('first-' + ++calls), before: [] }) });
  const results = await Promise.all(Array.from({ length: 10 }, () => store.record(request)));
  assert.equal(calls, 1);
  for (const result of results) assert.deepEqual(result, { entryId: 'first-1', merged: false });
  await store.record(write({ uid: 'bob', fingerprint: 'another request' }));
  assert.deepEqual(await store.entries('alice', day), [entry('first-1')]);
  assert.deepEqual(await store.entries('bob', day), [entry('new')]);
  assert.deepEqual(await store.entries('unknown', day), []);
  assert.deepEqual(await store.cards('unknown'), []);
  await assert.rejects(store.record(write({ uid: 'unknown' })), { code: 'NOT_FOUND' });
});

test('A lost merge response replays the original receipt even after another merge removed its entry.', async () => {
  const store = journal([entry('first')]);
  const request = write({ prepare: (_, entries) => saveActivity(entries, entry('second', noon + 60_000)) });
  await store.record(request);
  await store.record(write({
    operationId: 'another',
    prepare: (_, entries) => saveActivity(entries, entry('third', noon + 120_000)),
  }));
  const saved = await store.entries('alice', day);
  assert.deepEqual(saved.map(value => value.id), ['third']);
  const retry = { ...request, prepare: () => assert.fail('A replay must skip preparation.') };
  const receipt = await store.record(retry);
  assert.deepEqual(receipt, { entryId: 'second', merged: true });
  receipt.entryId = 'mutated';
  assert.deepEqual(await store.record(retry), { entryId: 'second', merged: true });
  await assert.rejects(store.record({ ...retry, fingerprint: 'changed' }), { code: 'CONFLICT' });
  assert.deepEqual(await store.entries('alice', day), saved);
});

test('A failed review cannot mutate the card, entries or receipt, and a later approval can succeed.', async () => {
  const original = entry('original');
  const store = journal([original]);
  const [copy] = await store.entries('alice', day);
  const [cardCopy] = await store.cards('alice');
  assert.ok(copy && cardCopy);
  copy.note = 'edited';
  cardCopy.name = 'edited';
  for (const code of ['APPROVAL_REQUIRED', 'DENIED'] as const) {
    await assert.rejects(store.record(write({
      prepare: (current, entries) => {
        current.name = 'edited';
        for (const value of entries) value.note = 'edited';
        throw new ServiceError(code);
      },
    })), { code });
  }
  assert.deepEqual(await store.cards('alice'), [card]);
  assert.deepEqual(await store.entries('alice', day), [original]);
  const result = await store.record(write({ prepare: () => ({ entry: entry('approved'), before: [original] }) }));
  assert.deepEqual(result, { entryId: 'approved', merged: true });
  assert.deepEqual(await store.entries('alice', day), [entry('approved')]);
});

test('Every proposed replacement must appear exactly once and match the current snapshot.', async () => {
  const original = entry('original');
  const neighbor = entry('neighbor');
  const store = journal([original, neighbor]);
  const edited = { ...neighbor, note: 'changed since review' };
  const edit = await store.record(write({
    operationId: 'edit', prepare: () => ({ entry: edited, before: [neighbor] }),
  }));
  assert.deepEqual(edit, { entryId: 'neighbor', merged: false });
  for (const before of [[original, neighbor], [original, original], [original, entry('missing')]]) {
    await assert.rejects(store.record(write({
      prepare: () => ({ entry: entry('incoming'), before }),
    })), { code: 'CONFLICT' });
  }
  await assert.rejects(store.record(write({
    prepare: (_, entries) => {
      for (const value of entries) value.note = 'fabricated';
      return { entry: entry('incoming'), before: entries };
    },
  })), { code: 'CONFLICT' });
  assert.deepEqual(await store.entries('alice', day), [edited, original]);
});

test('An unapproved ID collision cannot overwrite an entry on this day or another day.', async () => {
  const start = entry('start', from);
  const next = entry('next', day.until);
  const store = journal([start, next]);
  assert.deepEqual(await store.entries('alice', day), [start]);
  for (const [id, before] of [['start', []], ['next', [start]], ['next', [next]]] as const) {
    await assert.rejects(store.record(write({
      prepare: () => ({ entry: entry(id), before: [...before] }),
    })), { code: 'CONFLICT' });
  }
  assert.deepEqual(await store.entries('alice', day), [start]);
  assert.deepEqual(await store.entries('alice', {
    date: '2026-12-21', from: day.until, until: day.until + 86_400_000,
  }), [next]);
});

test('A full day allows a replacement but rejects a net addition and never truncates an oversized read.', async () => {
  const full = Array.from({ length: 400 }, (_, i) => entry('original-' + i));
  const store = journal(full);
  assert.equal((await store.entries('alice', day)).length, 400);
  await assert.rejects(store.record(write()), { code: 'LIMIT_EXCEEDED' });
  await store.record(write({ prepare: (_, entries) => ({ entry: entry('new'), before: entries.slice(0, 1) }) }));
  assert.equal((await store.entries('alice', day)).length, 400);
  const over = journal([...full, entry('too-many')]);
  await assert.rejects(over.entries('alice', day), { code: 'LIMIT_EXCEEDED' });
  await assert.rejects(over.record(write({
    prepare: () => assert.fail('An incomplete day must never reach preparation.'),
  })), { code: 'LIMIT_EXCEEDED' });
  await assert.rejects(store.record(write({
    operationId: 'overflow', prepare: () => ({ entry: entry('overflow'), before: [...full, entry('extra')] }),
  })), { code: 'LIMIT_EXCEEDED' });
});

test('Invalid paths, day boundaries and entry schemas fail before any data is written.', async () => {
  const store = journal();
  for (const bad of ['', '..', 'a/b', '__reserved__', 'x'.repeat(129)]) {
    await assert.rejects(store.cards(bad), { code: 'INVALID_INPUT' });
    await assert.rejects(store.entries(bad, day), { code: 'INVALID_INPUT' });
    for (const field of ['uid', 'operationId', 'cardId']) {
      await assert.rejects(store.record(write({ [field]: bad })), { code: 'INVALID_INPUT' });
    }
  }
  await assert.rejects(store.entries('alice', { ...day, until: from }), { code: 'INVALID_INPUT' });
  await assert.rejects(store.record(write({ cardId: 'missing' })), { code: 'NOT_FOUND' });
  for (const invalid of [
    entry('a/b'), entry('next', day.until), { ...entry('other'), cardId: 'another' },
    { ...entry('extended'), fingerprint: 'metadata' },
  ]) {
    await assert.rejects(store.record(write({
      prepare: () => ({ entry: invalid, before: [] }),
    })), { code: 'INVALID_INPUT' });
  }
  assert.deepEqual(await store.entries('alice', day), []);
});
