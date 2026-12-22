import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createEntry, dateKey, type Card } from 'daily-karte';
import { linkAccount, linkId, unlinkAccount } from '../src/access/links.ts';
import { execute } from '../src/application.ts';
import { openLocalDatabase, startLinkedPilot } from '../src/linked.ts';
import type { PendingReport } from '../src/policy/reports.ts';
import { FirestoreJournal, MemoryJournal } from '../src/store/index.ts';
import { createLocalIssuer } from './local-issuer.ts';

const host = process.env.FIRESTORE_EMULATOR_HOST;
const project = 'demo-daily-karte';
const required = process.env.REQUIRE_LINKED_PILOT === '1';

test('Linked mode requires an explicit local verifier for both identities.', async () => {
  const config = await createLocalIssuer();
  const options = { ...config, ownerAuth: { verifyIdToken: async () => undefined } };
  for (const setting of ['ownerAuth', 'verifyClaims']) {
    await assert.rejects(startLinkedPilot({ ...options, [setting]: undefined }), /local OAuth and owner verifiers/);
  }
});

test('Linked mode refuses a missing or remote Firestore emulator.', () => {
  try {
    delete process.env.FIRESTORE_EMULATOR_HOST;
    assert.throws(openLocalDatabase, /loopback/);
    for (const invalid of ['127.0.0.1:0', '127.0.0.1:65536', 'db.example:8080', '127.0.0.1:1234/path']) {
      process.env.FIRESTORE_EMULATOR_HOST = invalid;
      assert.throws(openLocalDatabase, /loopback/);
    }
  } finally {
    if (host === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
    else process.env.FIRESTORE_EMULATOR_HOST = host;
  }
});

test('Only the current Berlin day can be read without review, even across a daylight saving transition.', async t => {
  const caller = { uid: 'a', clientId: 'test', scopes: ['summary:read'], summaryTodayOnly: true };
  const journal = new MemoryJournal({});
  const read = t.mock.method(journal, 'summary');
  const query = (now: string, date: string) => execute({
    journal, clock: () => Date.parse(now),
  }, caller, 'get_summary', { date });
  const before = '2026-03-29T21:59:59Z';
  const after = '2026-03-29T22:00:00Z';
  await assert.rejects(query(before, '2026-03-30'), { code: 'DENIED' });
  await assert.rejects(query(after, '2026-03-29'), { code: 'DENIED' });
  assert.equal(read.mock.callCount(), 0);
  await query(before, '2026-03-29');
  await query(after, '2026-03-30');
  assert.equal(read.mock.callCount(), 2);
});

test('Two OAuth clients receive only their own approved Firestore reports and lose access on unlink.', {
  skip: !host && !required ? 'The linked pilot requires a loopback Firestore emulator.' : false,
  timeout: 40_000,
}, async t => {
  const db = openLocalDatabase();
  const { connect, ...oauth } = await createLocalIssuer();
  const accounts = (['first', 'second'] as const).map((subject, index) => ({
    issuer: oauth.issuer, clientId: oauth.clientId, subject, uid: randomUUID(),
    minutes: index ? 10 : 25, session: randomUUID(),
  }));
  const [a, b] = accounts;
  const ownerAuth = {
    async verifyIdToken(value: string, checkRevoked: true) {
      const owner = accounts.find(row => row.session === value);
      if (!owner || !checkRevoked) throw new Error('Invalid local session.');
      return {
        uid: owner.uid, sub: owner.uid, aud: project, iss: 'https://securetoken.google.com/' + project,
        firebase: { sign_in_provider: 'google.com' },
      };
    },
  };
  const pilot = await startLinkedPilot({ ...oauth, ownerAuth, timeoutMs: 15_000 });
  t.after(async () => {
    try {
      await pilot.close();
      for (const row of accounts) {
        await db.collection('mcpAccountLinks').doc(linkId(row)).delete();
        await db.collection('mcpReportReviews').doc(row.uid).delete();
        await db.recursiveDelete(db.collection('users').doc(row.uid));
      }
    } finally {
      await db.terminate();
    }
  });
  const date = '2026-12-21';
  for (const row of accounts) {
    const user = db.collection('users').doc(row.uid);
    const card: Card = { id: row.subject, name: row.subject, duration: row.minutes, icon: 'book', color: 'sage' };
    const entry = createEntry(card, { now: Date.parse(date + 'T12:00:00Z'), note: 'Private sample note.' });
    await user.collection('cards').doc(card.id).create(card);
    await user.collection('entries').doc(entry.id).create(entry);
    await linkAccount(db, row);
  }
  const first = await connect(pilot.mcpPort, 'first');
  t.after(() => first.close());
  const second = await connect(pilot.mcpPort, 'second');
  t.after(() => second.close());
  const mcp = 'http://127.0.0.1:' + pilot.mcpPort;
  const owner = 'http://127.0.0.1:' + pilot.ownerPort;
  const ordinary = await fetch(mcp + '/review/pending');
  assert.equal(ordinary.status, 404);
  const challenge = await fetch(mcp + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' } });
  assert.equal(challenge.status, 401);
  const { tools } = await first.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_period_summary', 'get_summary', 'list_cards']);
  assert.ok(tools.every(tool => tool.annotations?.readOnlyHint));
  assert.match(tools.find(tool => tool.name === 'get_summary')?.description ?? '', /today/i);
  for (const [client, row] of [[first, a], [second, b]] as const) {
    const cards = await client.callTool({ name: 'list_cards', arguments: {} });
    assert.deepEqual(cards.structuredContent, {
      cards: [{ id: row.subject, name: row.subject, duration: row.minutes }],
    });
    const today = dateKey(Date.now());
    const daily = await client.callTool({ name: 'get_summary', arguments: { date: today } });
    assert.deepEqual(daily.structuredContent, {
      count: Number(date === today), totalMinutes: date === today ? row.minutes : 0,
    });
    const past = await client.callTool({ name: 'get_summary', arguments: { date: '2021-01-03' } });
    assert.equal(past.isError, true);
    assert.equal(past.structuredContent, undefined);
    assert.match(JSON.stringify(past.content), /DENIED/);
  }
  const pending = async (account: typeof a): Promise<PendingReport[]> => {
    const r = await fetch(owner + '/review/pending', { headers: { authorization: 'Bearer ' + account.session } });
    assert.equal(r.status, 200);
    return (await r.json()).pending;
  };
  async function next(account: typeof a) {
    for (let i = 0; i < 100; i++) {
      const [report] = await pending(account);
      if (report) return report;
      await delay(50);
    }
    assert.fail('The owner did not receive a pending report.');
  }
  async function respond(account: typeof a, id: string, decision: 'allow' | 'deny') {
    const r = await fetch(owner + '/review/decision', {
      method: 'POST', headers: { authorization: 'Bearer ' + account.session, 'content-type': 'application/json' },
      body: JSON.stringify({ id, decision }),
    });
    return r.status;
  }
  const report = (client: typeof first, period: 'week' | 'month') =>
    client.callTool({ name: 'get_period_summary', arguments: { date, period } });
  const original = FirestoreJournal.prototype.summary;
  const reads = t.mock.method(FirestoreJournal.prototype, 'summary');
  const week = report(first, 'week');
  const request = await next(a);
  assert.deepEqual(request, {
    id: request.id, clientId: oauth.clientId, period: 'week', from: date, through: '2026-12-27',
    expiresAt: request.expiresAt,
  });
  assert.ok(request.expiresAt > Date.now());
  assert.deepEqual(await pending(b), []);
  assert.equal(await respond(b, request.id, 'allow'), 409);
  const month = report(second, 'month');
  const other = await next(b);
  assert.equal(other.from, '2026-12-01');
  assert.equal(other.through, '2026-12-31');
  assert.equal(await respond(a, other.id, 'allow'), 409);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(await respond(b, other.id, 'allow'), 204);
  assert.equal(await respond(a, request.id, 'allow'), 204);
  for (const [result, row, length] of [[await week, a, 7], [await month, b, 31]] as const) {
    const data = result.structuredContent;
    assert.ok(!result.isError && data && typeof data === 'object' && 'days' in data && Array.isArray(data.days));
    assert.equal(data.days.length, length);
    assert.deepEqual(data.days.filter(day => day.count), [{ date, count: 1, totalMinutes: row.minutes }]);
    assert.doesNotMatch(JSON.stringify(result), /Private sample note|entryId|cardId/);
  }
  const repeated = report(first, 'week');
  const fresh = await next(a);
  assert.notEqual(fresh.id, request.id);
  assert.equal(await respond(a, request.id, 'allow'), 409);
  assert.equal(await respond(a, fresh.id, 'deny'), 204);
  assert.equal((await repeated).isError, true);
  assert.equal((await repeated).structuredContent, undefined);
  const blocked = report(first, 'month');
  const last = await next(a);
  await unlinkAccount(db, a);
  assert.equal(await respond(a, last.id, 'allow'), 204);
  assert.equal((await blocked).isError, true);
  assert.equal((await blocked).structuredContent, undefined);
  assert.deepEqual(await pending(a), []);
  assert.deepEqual(await pending(b), []);
  assert.equal(reads.mock.callCount(), 38);
  assert.ok(!(await second.callTool({ name: 'list_cards', arguments: {} })).isError);
  // A grant can be revoked while Firestore is still calculating a multi-day result.
  reads.mock.mockImplementationOnce(async function (this: FirestoreJournal, uid, day) {
    const result = await original.call(this, uid, day);
    await unlinkAccount(db, b);
    return result;
  });
  const inFlight = report(second, 'week');
  const active = await next(b);
  assert.equal(await respond(b, active.id, 'allow'), 204);
  const revoked = await inFlight;
  assert.equal(revoked.isError, true);
  assert.equal(revoked.structuredContent, undefined);
  assert.match(JSON.stringify(revoked.content), /UNAUTHENTICATED/);
  assert.equal(reads.mock.callCount(), 45);
});
