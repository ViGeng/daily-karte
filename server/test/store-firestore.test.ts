import { scopes } from '../src/contracts.ts';
import { createIdentity } from '../src/access/index.ts';
import { execute } from '../src/application.ts';
import { createHttpServer } from '../src/http.ts';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Firestore } from '@google-cloud/firestore';
import type { Card, Entry } from 'daily-karte';
import { ServiceError } from '../src/contracts.ts';
import type { Approvals, Receipt, Review, Write } from '../src/contracts.ts';
import { FirestoreJournal } from '../src/store/index.ts';

const card: Card = { id: 'coffee', name: 'Coffee', icon: 'coffee', color: 'rose', duration: 10 };
const from = Date.UTC(2026, 11, 20);
const day = { date: '2026-12-20', from, until: from + 86_400_000 };
const original: Entry = {
  ...card, id: 'original', cardId: card.id, start: from - 600_000, end: from,
  estimated: true, note: 'synthetic note', createdAt: from,
};
const replacement = { ...original, id: 'replacement' };
const request: Write = {
  uid: 'alice', operationId: 'operation', fingerprint: JSON.stringify({ note: original.note }),
  cardId: card.id, day, prepare: (_, entries) => ({ entry: replacement, before: entries }),
};

// This double scripts the snapshots the SDK would supply on successive attempts.
// It records writes without trying to implement Firestore locking or query semantics.
function scriptedTransactions(days: Entry[][], commitError?: Error) {
  const attempts: { reads: string[]; writes: Map<string, unknown> }[] = [];
  const committed = new Map<string, unknown>();
  class Ref {
    path: string;
    constructor(path: string) { this.path = path; }
    async get() { return { data: () => committed.get(this.path) }; }
    collection(name: string) { return new Ref(this.path + '/' + name); }
    doc(id: string) { return new Ref(this.path + '/' + id); }
    where(field: string, op: string, value: number) { return new Ref(this.path + ' ' + field + op + value); }
    orderBy(field: string) { return new Ref(this.path + ' order ' + field); }
    limit(count: number) { return new Ref(this.path + ' limit ' + count); }
  }
  const db = {
    collection: (name: string) => new Ref(name),
    async runTransaction(run: (transaction: unknown) => Promise<Receipt>) {
      for (const [index, entries] of days.entries()) {
        const reads: string[] = [];
        const writes = new Map<string, unknown>();
        attempts.push({ reads, writes });
        const result = await run({
          async get(ref: Ref) {
            if (writes.size) throw new Error('All reads must precede writes.');
            reads.push(ref.path);
            if (ref.path.includes('/entries ')) {
              return { size: entries.length, docs: entries.map(entry => ({ id: entry.id, data: () => entry })) };
            }
            if (ref.path.endsWith('/cards/coffee')) return { id: card.id, data: () => card };
            return ref.get();
          },
          create: (ref: Ref, value: unknown) => {
            if (entries.some(entry => ref.path.endsWith('/entries/' + entry.id))) {
              throw new Error('A create cannot replace an existing entry.');
            }
            writes.set(ref.path, value);
          },
          set: (ref: Ref, value: unknown) => writes.set(ref.path, value),
          delete: (ref: Ref) => writes.set(ref.path, null),
        });
        if (index === days.length - 1) {
          if (commitError) throw commitError;
          for (const [path, value] of writes) committed.set(path, value);
          return result;
        }
      }
      throw new Error('The script requires at least one attempt.');
    },
  };
  return { db: db as unknown as Firestore, attempts, committed };
}

test('A scripted retry reads fresh neighbors and rechecks consent before committing any changes.', async () => {
  const edited = { ...original, note: 'changed since review' };
  for (const [current, code] of [[edited, 'APPROVAL_REQUIRED'], [original, 'DENIED']] as const) {
    const { db, attempts, committed } = scriptedTransactions([[original], [current]]);
    const seen: Entry[][] = [];
    await assert.rejects(new FirestoreJournal(db).record({
      ...request,
      prepare: (_, entries) => {
        seen.push(entries);
        if (entries[0]?.note !== original.note) throw new ServiceError('APPROVAL_REQUIRED');
        if (seen.length > 1) throw new ServiceError('DENIED');
        return { entry: replacement, before: entries };
      },
    }), { code });
    assert.deepEqual(seen, [[original], [current]]);
    assert.equal(attempts[0]?.writes.size, 3);
    assert.equal(attempts[1]?.writes.size, 0);
    assert.equal(committed.size, 0);
  }
});

test('Linked appends check the current owner on every transaction attempt, including retries.', async () => {
  const { db, attempts, committed } = scriptedTransactions([[], []]);
  const journal = new FirestoreJournal(db, { requireLink: true });
  const linkId = 'a'.repeat(64);
  const ref = 'mcpAccountLinks/' + linkId;
  const linked = { ...request, linkId };
  await assert.rejects(journal.record(request), { code: 'DENIED' });
  await assert.rejects(journal.record({ ...linked, linkId: '../other' }), { code: 'DENIED' });
  for (const invalid of [{ uid: 'other', active: true }, { uid: request.uid, active: 'true' }]) {
    committed.set(ref, invalid);
    await assert.rejects(journal.record(linked), { code: 'DENIED' });
    assert.deepEqual(attempts.at(-1)?.reads, [ref]);
  }
  committed.set(ref, { uid: request.uid, active: true });
  await assert.rejects(journal.record({
    ...linked,
    prepare() {
      committed.set(ref, { uid: request.uid, active: false });
      return { entry: replacement, before: [] };
    },
  }), { code: 'DENIED' });
  assert.equal(attempts.at(-2)?.writes.size, 2);
  assert.deepEqual(attempts.at(-1)?.reads, [ref]);
  assert.deepEqual([...committed.keys()], [ref]);
});

test('A linked transaction cannot replace or remove existing records even if preparation requests it.', async () => {
  const { db, committed } = scriptedTransactions([[original]]);
  const linkId = 'b'.repeat(64);
  const ref = 'mcpAccountLinks/' + linkId;
  committed.set(ref, { uid: request.uid, active: true });
  const journal = new FirestoreJournal(db, { requireLink: true });
  for (const entry of [original, replacement]) {
    const prepare = () => ({ entry, before: [original] });
    await assert.rejects(journal.record({ ...request, linkId, prepare }), { code: 'DENIED' });
  }
  assert.deepEqual([...committed.keys()], [ref]);
});

test('The scripted transaction stores a minimal receipt and a new adapter reads it before any card or day.', async () => {
  const { db, attempts, committed } = scriptedTransactions([[original]]);
  const receipt = await new FirestoreJournal(db).record(request);
  assert.deepEqual(receipt, { entryId: replacement.id, merged: true });
  const operation = 'users/alice/mcpReceipts/operation';
  assert.deepEqual(attempts[0]?.reads, [
    operation, 'users/alice/cards/coffee', 'users/alice/entries end>=' + from + ' end<' + day.until + ' order end limit 401',
  ]);
  assert.deepEqual(committed.get('users/alice/entries/replacement'), replacement);
  assert.equal(committed.get('users/alice/entries/original'), null);
  const saved = committed.get(operation) as Record<string, unknown>;
  assert.deepEqual(Object.keys(saved).sort(), ['entryId', 'fingerprint', 'merged']);
  assert.match(String(saved.fingerprint), /^[a-f0-9]{64}$/);
  const restarted = new FirestoreJournal(db);
  const retry = { ...request, prepare: () => assert.fail('A receipt must bypass preparation.') };
  assert.deepEqual(await restarted.record(retry), receipt);
  assert.deepEqual(attempts[1]?.reads, [operation]);
  assert.equal(attempts[1]?.writes.size, 0);
  await assert.rejects(restarted.record({ ...retry, fingerprint: 'changed' }), { code: 'CONFLICT' });
});

test('A same-ID edit requires the exact previous entry and retains the edited document.', async () => {
  const { db, committed } = scriptedTransactions([[original]]);
  const edited = { ...original, note: 'edited' };
  const store = new FirestoreJournal(db);
  await assert.rejects(store.record({
    ...request, prepare: () => ({ entry: edited, before: [] }),
  }), { code: 'CONFLICT' });
  assert.equal(committed.size, 0);
  const write = { ...request, prepare: () => ({ entry: edited, before: [original] }) };
  const expected = { entryId: original.id, merged: false };
  assert.deepEqual(await store.record(write), expected);
  assert.deepEqual(committed.get('users/alice/entries/original'), edited);
  assert.deepEqual(await new FirestoreJournal(db).record(write), expected);
});

test('A failed commit distinguishes ID collisions from storage failures without leaking the underlying error.', async () => {
  for (const [status, code] of [[6, 'CONFLICT'], [14, 'UNAVAILABLE']] as const) {
    const error = Object.assign(new Error('synthetic private detail'), { code: status });
    const { db, committed, attempts } = scriptedTransactions([[original]], error);
    await assert.rejects(new FirestoreJournal(db).record(request), { code, message: code });
    assert.equal(attempts[0]?.writes.size, 3);
    assert.equal(committed.size, 0);
  }
});

test('A scripted 401st document blocks preparation and writes.', async () => {
  const { db, committed } = scriptedTransactions([Array(401).fill(original)]);
  await assert.rejects(new FirestoreJournal(db).record({
    ...request, prepare: () => assert.fail('The query exceeded the day limit.'),
  }), { code: 'LIMIT_EXCEEDED' });
  assert.equal(committed.size, 0);
});

const host = process.env.FIRESTORE_EMULATOR_HOST;
const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/.exec(host ?? '');
const localEmulator = loopback && Number(loopback[1]) <= 65535;

test('The local Firestore emulator commits merges atomically and persists receipts across adapter restarts.', {
  skip: localEmulator ? false : 'The test requires an explicit loopback FIRESTORE_EMULATOR_HOST.',
}, async () => {
  assert.ok(host && localEmulator);
  const { Firestore } = await import('@google-cloud/firestore');
  const db = new Firestore({ projectId: 'demo-daily-karte', host, ssl: false });
  const uid = 'test-' + randomUUID();
  const account = db.collection('users').doc(uid);
  const cardRef = account.collection('cards').doc(card.id);
  const entries = account.collection('entries');
  const outside = { ...original, id: 'taken', start: day.until - 600_000, end: day.until };
  const receipts = account.collection('mcpReceipts');
  const operation = receipts.doc(request.operationId);
  const conflict = receipts.doc('collision');
  try {
    await db.batch().create(cardRef, card).create(entries.doc(original.id), original)
      .create(entries.doc(outside.id), outside).commit();
    const store = new FirestoreJournal(db);
    assert.deepEqual(await store.cards(uid), [card]);
    assert.deepEqual(await store.entries(uid, day), [original]);
    await assert.rejects(store.record({
      ...request, uid, operationId: conflict.id,
      prepare: (_, before) => ({ entry: { ...replacement, id: outside.id }, before }),
    }), { code: 'CONFLICT' });
    assert.deepEqual((await entries.doc(outside.id).get()).data(), outside);
    assert.deepEqual(await store.entries(uid, day), [original]);
    assert.equal((await conflict.get()).exists, false);

    const write = { ...request, uid };
    const expected = { entryId: replacement.id, merged: true };
    assert.deepEqual(await Promise.all([store.record(write), store.record(write)]), [expected, expected]);
    assert.deepEqual(await store.entries(uid, day), [replacement]);
    const saved = (await operation.get()).data();
    assert.ok(saved);
    assert.deepEqual(Object.keys(saved).sort(), ['entryId', 'fingerprint', 'merged']);
    assert.equal(JSON.stringify(saved).includes(original.note), false);
    await cardRef.delete();
    const restarted = new FirestoreJournal(db);
    assert.deepEqual(await restarted.record(write), expected);
    await assert.rejects(restarted.record({ ...write, fingerprint: 'changed' }), { code: 'CONFLICT' });
  } finally {
    try {
      await db.batch().delete(cardRef).delete(entries.doc(original.id)).delete(entries.doc(outside.id))
        .delete(entries.doc(replacement.id)).delete(operation).delete(conflict).commit();
    } finally {
      await db.terminate();
    }
  }
});

test('An external edit during async merge approval invalidates the review before the emulator commits.', {
  skip: localEmulator ? false : 'The test requires an explicit loopback FIRESTORE_EMULATOR_HOST.',
  timeout: 20_000,
}, async () => {
  assert.ok(host && localEmulator);
  const { Firestore } = await import('@google-cloud/firestore');
  const db = new Firestore({ projectId: 'demo-daily-karte', host, ssl: false });
  const uid = 'review-' + randomUUID();
  const user = db.collection('users').doc(uid);
  const source = user.collection('entries').doc(original.id);
  const receipts = user.collection('mcpReceipts');
  const journal = new FirestoreJournal(db);
  const caller = { uid, clientId: 'fixture', scopes: [scopes.record_activity, scopes.merge_activity] };
  const edited = { ...original, note: 'External edit' };
  const reviews: Review[] = [];
  const approvals: Approvals = {
    async consume(principal, review) {
      assert.equal(principal.uid, uid);
      assert.equal(review.action, 'merge_activity');
      reviews.push(structuredClone(review));
      // This separate write must finish while consent is pending, outside the capture transaction.
      if (reviews.length === 1) await source.update({ note: edited.note });
      return true;
    },
  };
  const services = { journal, approvals, clock: () => from + 600_000 };
  const capture = { operationId: 'stale', cardId: card.id, note: 'Incoming note' };
  try {
    await db.batch().create(user.collection('cards').doc(card.id), card).create(source, original).commit();
    await assert.rejects(execute(services, caller, 'record_activity', capture), { code: 'CONFLICT' });
    assert.equal(reviews.length, 1);
    assert.deepEqual(await journal.entries(uid, day), [edited]);
    assert.equal((await receipts.get()).size, 0);

    const fresh = { ...capture, operationId: 'fresh' };
    const result = await execute(services, caller, 'record_activity', fresh);
    assert.equal(reviews.length, 2);
    assert.notEqual(reviews[0].arguments.versions, reviews[1].arguments.versions);
    const saved = await journal.entries(uid, day);
    assert.equal(saved.length, 1);
    assert.deepEqual(result, { entryId: saved[0].id, merged: true });
    assert.equal(saved[0].note, edited.note + '\n' + capture.note);
    assert.equal(saved[0].duration, 20);
    assert.deepEqual(await execute(services, caller, 'record_activity', fresh), result);
    assert.equal(reviews.length, 2);
    assert.deepEqual(await journal.entries(uid, day), saved);
    assert.deepEqual((await receipts.get()).docs.map(doc => doc.id), [fresh.operationId]);
  } finally {
    try {
      await db.recursiveDelete(user);
    } finally {
      await db.terminate();
    }
  }
});

test('An MCP capture survives a client restart and remains isolated in the local Firestore emulator.', {
  skip: localEmulator ? false : 'The test requires an explicit loopback FIRESTORE_EMULATOR_HOST.',
  timeout: 20_000,
}, async t => {
  assert.ok(host && localEmulator);
  const { Firestore } = await import('@google-cloud/firestore');
  const db = new Firestore({ projectId: 'demo-daily-karte', host, ssl: false });
  const a = 'demo-' + randomUUID();
  const b = 'demo-' + randomUUID();
  const users = db.collection('users');
  const issuer = 'https://issuer.example';
  const audience = 'https://journal.example/mcp';
  const links = new Map([['first', a], ['second', b]]);
  const identity = createIdentity({
    issuer, audience,
    verifyClaims: async sub => ({
      sub, iss: issuer, aud: audience, client_id: 'fixture', exp: Math.floor(Date.now() / 1000) + 60,
      scope: Object.values(scopes).join(' '),
    }),
    lookup: async (_iss, sub) => links.get(sub),
  });
  const server = createHttpServer({ identity, journal: new FirestoreJournal(db), clock: () => Date.UTC(2026, 8, 1, 12) });
  const clients: Client[] = [];
  t.after(async () => {
    try {
      await Promise.all(clients.map(client => client.close()));
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
      for (const uid of [a, b]) await db.recursiveDelete(users.doc(uid));
    } finally {
      await db.terminate();
    }
  });
  for (const uid of [a, b]) await users.doc(uid).collection('cards').doc(card.id).create(card);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = new URL('http://127.0.0.1:' + address.port + '/mcp');
  async function connect(which: string) {
    const client = new Client({ name: 'emulator-test', version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: 'Bearer ' + which } },
    }));
    return client;
  }
  const first = await connect('first');
  const second = await connect('second');
  const capture = { name: 'record_activity', arguments: {
    operationId: 'demo-reading-1', cardId: card.id, durationMinutes: 25, note: 'private fixture',
  } };
  const query = { name: 'get_summary', arguments: { date: '2026-09-01' } };
  const recorded = await first.callTool(capture);
  assert.ok(!recorded.isError && recorded.structuredContent);
  assert.doesNotMatch(JSON.stringify(recorded), /private fixture/);
  await first.close();
  const restarted = await connect('first');
  assert.deepEqual((await restarted.callTool(capture)).structuredContent, recorded.structuredContent);
  assert.deepEqual((await restarted.callTool(query)).structuredContent, { count: 1, totalMinutes: 25 });
  assert.deepEqual((await second.callTool(query)).structuredContent, { count: 0, totalMinutes: 0 });
  assert.equal((await users.doc(a).collection('entries').get()).size, 1);
  assert.equal((await users.doc(b).collection('entries').get()).size, 0);
  links.delete('first');
  assert.equal((await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer first' }, body: '{}',
  })).status, 401);
});
