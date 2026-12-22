import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createEntry, dateKey, type Card } from 'daily-karte';
import { startIdentityPilot } from '../src/identity.ts';
import { openLocalDatabase } from '../src/linked.ts';
import type { PendingReport } from '../src/policy/reports.ts';
import { signInGoogle, deleteTestUser } from './firebase-login.ts';
import { connectIdentity } from './identity-client.ts';

const ready = process.env.FIREBASE_AUTH_EMULATOR_HOST && process.env.FIRESTORE_EMULATOR_HOST;
const required = process.env.REQUIRE_AUTH_PILOT === '1';

test('Firebase users complete OAuth discovery and approve only their own single report.', {
  skip: !ready && !required ? 'The identity test requires the local Auth and Firestore emulators.' : false,
  timeout: 40_000,
}, async t => {
  const pilot = await startIdentityPilot();
  const db = openLocalDatabase();
  const users: string[] = [];
  const bindings = (uid: string) => db.collection('mcpAccountLinks').where('uid', '==', uid).get();
  t.after(async () => {
    try {
      await pilot.close();
      for (const uid of users) {
        for (const link of (await bindings(uid)).docs) await link.ref.delete();
        await db.collection('mcpReportReviews').doc(uid).delete();
        await db.recursiveDelete(db.collection('users').doc(uid));
        await deleteTestUser(uid);
      }
    } finally {
      await db.terminate();
    }
  });
  const date = '2026-03-23';
  async function account(name: string, duration: number) {
    const { uid, idToken } = await signInGoogle(randomUUID());
    users.push(uid);
    const user = db.collection('users').doc(uid);
    const card: Card = { id: name, name, duration, icon: 'book', color: 'sage' };
    const entry = createEntry(card, { now: Date.parse(date + 'T12:00:00Z'), note: 'Private sample note.' });
    await user.collection('cards').doc(name).create(card);
    await user.collection('entries').doc(entry.id).create(entry);
    const wrongIdentity = await fetch('http://127.0.0.1:' + pilot.mcpPort + '/mcp', {
      method: 'POST', redirect: 'error', body: '{}',
      headers: { authorization: 'Bearer ' + idToken, 'content-type': 'application/json' },
    });
    assert.equal(wrongIdentity.status, 401);
    await connectIdentity(pilot, idToken, 'deny');
    assert.ok((await bindings(uid)).empty);
    const client = await connectIdentity(pilot, idToken, 'allow');
    assert.ok(client);
    t.after(() => client.close());
    assert.equal((await bindings(uid)).size, 1);
    const cards = await client.callTool({ name: 'list_cards', arguments: {} });
    assert.deepEqual(cards.structuredContent, { cards: [{ id: name, name, duration }] });
    const today = dateKey(Date.now());
    const daily = await client.callTool({ name: 'get_summary', arguments: { date: today } });
    assert.deepEqual(daily.structuredContent, {
      count: Number(date === today), totalMinutes: date === today ? duration : 0,
    });
    const history = await client.callTool({ name: 'get_summary', arguments: { date: '2021-01-03' } });
    assert.ok(history.isError && !history.structuredContent);
    const owner = 'http://127.0.0.1:' + pilot.ownerPort + '/review/';
    const authorization = 'Bearer ' + idToken;
    async function pending(): Promise<PendingReport[]> {
      const response = await fetch(owner + 'pending', { headers: { authorization }, redirect: 'error' });
      assert.equal(response.status, 200);
      return (await response.json()).pending;
    }
    async function decide(id: string, decision: 'allow' | 'deny') {
      const response = await fetch(owner + 'decision', {
        method: 'POST', redirect: 'error', headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ id, decision }),
      });
      return response.status;
    }
    const report = () => client.callTool({ name: 'get_period_summary', arguments: { date, period: 'week' } });
    return { pending, decide, report };
  }
  const first = await account('reading', 25);
  const second = await account('walk', 10);
  async function next() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [review] = await first.pending();
      if (review) return review;
      await delay(50);
    }
    assert.fail('The owner did not receive the report request.');
  }
  const week = first.report();
  const request = await next();
  assert.ok(request.from === date && request.through === '2026-03-29' && request.clientId === pilot.clientId);
  assert.deepEqual(await second.pending(), []);
  assert.equal(await second.decide(request.id, 'allow'), 409);
  assert.equal(await first.decide(request.id, 'allow'), 204);
  const result = await week;
  const data = result.structuredContent;
  assert.ok(!result.isError && data && typeof data === 'object' && 'days' in data && Array.isArray(data.days));
  assert.equal(data.days.length, 7);
  assert.deepEqual(data.days.filter(day => day.count), [{ date, count: 1, totalMinutes: 25 }]);
  assert.doesNotMatch(JSON.stringify(result), /Private sample note|entryId|cardId/);
  const repeated = first.report();
  const fresh = await next();
  assert.notEqual(fresh.id, request.id);
  assert.equal(await first.decide(request.id, 'allow'), 409);
  assert.equal(await first.decide(fresh.id, 'deny'), 204);
  const rejected = await repeated;
  assert.ok(rejected.isError && !rejected.structuredContent);
  assert.deepEqual(await first.pending(), []);
});
