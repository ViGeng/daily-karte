import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { dateKey, type Card } from 'daily-karte';
import { createHostedServer } from '../src/hosted.ts';
import { openLocalDatabase } from '../src/linked.ts';
import type { PendingReport } from '../src/policy/reports.ts';
import { clientId, connect, createChatGPTClient, listen, origin, resource } from './hosted-client.ts';

const projectId = 'demo-daily-karte';
const scopes = ['cards:read', 'activities:write', 'summary:read', 'reports:read'];
const required = process.env.REQUIRE_AUTH_PILOT === '1';

test('Signed sessions isolate chat previews, bind native write submissions and require separate monthly decisions.', {
  skip: !process.env.FIRESTORE_EMULATOR_HOST && !required ? 'This test needs a loopback Firestore emulator.' : false,
  timeout: 40_000,
}, async t => {
  const identities = ['reading', 'walking', 'excluded'].map(name => ({
    name, uid: randomUUID(), session: randomUUID(), age: 0, revoked: false,
  }));
  const [a, b, excluded] = identities;
  const auth = {
    async getUser(uid: string) {
      const row = identities.find(item => item.uid === uid);
      if (!row) throw new Error('Unknown local user.');
      return { uid, disabled: row.revoked, emailVerified: true, providerData: [{ providerId: 'google.com' }],
        tokensValidAfterTime: new Date(0).toUTCString() };
    },
    async verifyIdToken(value: string, checkRevoked: true) {
      const row = identities.find(item => item.session === value);
      if (!row || checkRevoked !== true || row.revoked) throw new Error('Invalid local sign-in.');
      return {
        uid: row.uid, sub: row.uid, aud: projectId, iss: 'https://securetoken.google.com/' + projectId,
        auth_time: Math.floor(Date.now() / 1000) - row.age, email_verified: true,
        firebase: { sign_in_provider: 'google.com' },
      };
    },
  };
  const db = openLocalDatabase();
  const links = (uid: string) => db.collection('mcpAccountLinks').where('uid', '==', uid).get();
  const user = (uid: string) => db.collection('users').doc(uid);
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  const { clientJwks, begin } = await createChatGPTClient();
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const server = await createHostedServer({
    origin, projectId, db, auth, clientJwks, allowedUids: [a.uid, b.uid], requestsPerMinute: 120,
  });
  t.after(async () => {
    try {
      await Promise.all(clients.map(client => client.close()));
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
      for (const { uid } of identities) {
        for (const item of (await links(uid)).docs) await item.ref.delete();
        await db.collection('mcpReportReviews').doc(uid).delete();
        await db.recursiveDelete(user(uid));
      }
    } finally {
      await db.terminate();
    }
  });
  const local = await listen(server);
  for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp']) {
    const response = await local(path);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).scopes_supported.sort(), [...scopes].sort());
  }
  assert.equal((await local('/review')).status, 200);
  assert.equal((await local('/review/pending')).status, 401);
  assert.equal((await local('/auth?' + begin('activities:merge').params)).status, 400);
  const authorize = (session: string, scope = scopes.join(' ')) =>
    begin(scope).signIn(local, session, 'Allow journal access');
  await assert.rejects(authorize(excluded.session), /cannot sign in/);
  const excludedOwner = await local('/review/pending', { headers: { authorization: 'Bearer ' + excluded.session } });
  assert.equal(excludedOwner.status, 401);
  assert.ok((await links(excluded.uid)).empty);
  a.age = 3600;
  await assert.rejects(authorize(a.session), /cannot sign in/);
  assert.ok((await links(a.uid)).empty);
  a.age = 0;

  async function signIn(session: string, requested = scopes) {
    const exchange = await authorize(session, requested.join(' '));
    const response = await exchange();
    assert.equal(response.status, 200);
    const grant = await response.json();
    assert.ok(grant.access_token);
    assert.deepEqual(grant.scope.split(' ').sort(), [...requested].sort());
    const client = await connect(local, grant.access_token);
    clients.push(client);
    return { client, grant };
  }

  async function account({ name, uid, session }: typeof a, duration: number) {
    const card: Card = { name, id: name, duration, icon: 'book', color: 'sage' };
    await user(uid).collection('cards').doc(name).create(card);
    const authorization = 'Bearer ' + session;
    const wrongIdentity = await local(resource, {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(wrongIdentity.status, 401);
    const { client, grant } = await signIn(session);
    assert.equal((await links(uid)).size, 1);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(),
      ['get_period_summary', 'get_summary', 'list_cards', 'preview_activity', 'record_activity']);
    for (const tool of tools) assert.equal(tool.annotations?.readOnlyHint, tool.name !== 'record_activity');
    const cards = await client.callTool({ name: 'list_cards', arguments: {} });
    assert.deepEqual(cards.structuredContent, { cards: [{ id: name, name, duration }] });
    const past = await client.callTool({ name: 'get_summary', arguments: { date: '2021-01-03' } });
    assert.ok(past.isError && !past.structuredContent);
    const today = async () => (await client.callTool({ name: 'get_summary', arguments: {} })).structuredContent;
    async function pending(): Promise<PendingReport[]> {
      const response = await local('/review/pending', { headers: { authorization } });
      assert.equal(response.status, 200);
      return (await response.json()).pending;
    }
    async function decide(id: string, decision: 'allow' | 'deny', asMcp = false) {
      const result = await local('/review/decision', {
        method: 'POST', body: JSON.stringify({ id, decision }),
        headers: {
          origin, 'content-type': 'application/json',
          authorization: asMcp ? 'Bearer ' + grant.access_token : authorization,
        },
      });
      return result.status;
    }
    const report = (period: 'week' | 'month') => client.callTool({ name: 'get_period_summary', arguments: { period } });
    const requestPreview = (args: Record<string, unknown>) => client.callTool({ name: 'preview_activity', arguments: args });
    async function preview(args: Record<string, unknown>) {
      const result = await requestPreview(args);
      assert.ok(!result.isError && result.structuredContent
        && typeof result.structuredContent === 'object' && 'preview' in result.structuredContent);
      return result.structuredContent.preview as Record<string, unknown>;
    }
    const record = (args: Record<string, unknown>) => client.callTool({ name: 'record_activity', arguments: args });
    return { today, pending, decide, report, record, preview, requestPreview };
  }
  const first = await account(a, 25);
  const second = await account(b, 10);
  async function next(owner: typeof first) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [review] = await owner.pending();
      if (review) return review;
      await delay(50);
    }
    assert.fail('The owner did not receive a review request.');
  }
  const capture = { operationId: randomUUID(), cardId: a.name, note: 'Private test note.' };
  const { client: restricted, grant } = await signIn(a.session, ['cards:read']);
  assert.ok(!(await restricted.callTool({ name: 'list_cards', arguments: {} })).isError);
  assert.ok((await restricted.callTool({ name: 'record_activity', arguments: capture })).isError);
  assert.ok((await restricted.callTool({ name: 'get_summary', arguments: {} })).isError);
  assert.deepEqual(await first.pending(), []);
  const date = dateKey(Date.now());
  assert.ok((await first.record(capture)).isError);
  const approval = await first.preview(capture);
  assert.equal(approval.cardName, a.name);
  assert.equal(approval.cardId, a.name);
  assert.equal(approval.durationMinutes, 25);
  assert.equal(approval.note, capture.note);
  assert.equal(dateKey(Date.parse(String(approval.endTime))), date);
  assert.match(String(approval.endTime), /[+]0[12]:00$/);
  assert.deepEqual(await first.pending(), []);
  assert.ok((await second.record(approval)).isError);
  assert.ok((await restricted.callTool({ name: 'record_activity', arguments: approval })).isError);
  for (const override of [{ note: 'Changed' }, { durationMinutes: 21 }, { cardId: b.name },
    { cardName: b.name }, { endTime: '2021-01-03T02:00:00+01:00' }, { approved: true }]) {
    assert.ok((await first.record({ ...approval, ...override })).isError);
  }
  assert.ok((await user(a.uid).collection('entries').get()).empty);
  assert.ok((await user(a.uid).collection('mcpReceipts').get()).empty);
  a.revoked = true;
  try {
    await assert.rejects(first.record(approval));
    assert.ok((await user(a.uid).collection('entries').get()).empty);
  } finally {
    a.revoked = false;
  }
  const written = await first.record(approval);
  assert.ok(!written.isError && written.structuredContent);
  assert.deepEqual((await first.record(approval)).structuredContent, written.structuredContent);
  const overlap = await first.requestPreview({ ...capture, operationId: randomUUID() });
  assert.ok(overlap.isError && !overlap.structuredContent);
  assert.match(JSON.stringify(overlap.content), /ACTIVITY_OVERLAP/);
  assert.doesNotMatch(JSON.stringify(overlap.content), /DENIED|permissions|Private test note/);
  assert.deepEqual(await first.today(), { count: 1, totalMinutes: 25 });
  assert.deepEqual(await second.today(), { count: 0, totalMinutes: 0 });
  const other = { ...capture, cardId: b.name };
  const replaced = await second.preview(other);
  const stale = await second.preview({ ...other, note: 'Corrected.' });
  assert.ok((await second.record(replaced)).isError);
  assert.ok((await user(b.uid).collection('entries').get()).empty);
  const card = user(b.uid).collection('cards').doc(b.name);
  await card.update({ duration: 50 });
  const changed = await second.record(stale);
  assert.ok(changed.isError && !changed.structuredContent);
  assert.ok((await user(b.uid).collection('entries').get()).empty);
  assert.ok((await user(b.uid).collection('mcpReceipts').get()).empty);
  await card.update({ duration: 10 });
  const retry = await second.preview(other);
  assert.notEqual(retry.previewId, stale.previewId);
  assert.ok(!(await second.record(retry)).isError);
  assert.deepEqual(await second.today(), { count: 1, totalMinutes: 10 });
  for (const { uid } of [a, b]) assert.equal((await user(uid).collection('entries').get()).size, 1);

  function checkReport(result: Awaited<ReturnType<typeof first.report>>, length: number) {
    const data = result.structuredContent;
    assert.ok(!result.isError && data && typeof data === 'object' && 'days' in data && Array.isArray(data.days));
    assert.equal(data.days.length, length);
    assert.deepEqual(data.days.filter(day => day.count), [{ date, count: 1, totalMinutes: 25 }]);
    assert.doesNotMatch(JSON.stringify(result), /Private test note|entryId|cardId/);
  }
  checkReport(await first.report('week'), 7);
  assert.deepEqual(await first.pending(), []);
  const month = first.report('month');
  const request = await next(first);
  assert.ok('period' in request && request.period === 'month' && request.clientId === clientId);
  assert.ok(request.from <= date && request.through >= date);
  assert.deepEqual(await second.pending(), []);
  assert.equal(await second.decide(request.id, 'allow'), 409);
  assert.equal(await first.decide(request.id, 'allow', true), 401);
  a.revoked = true;
  assert.equal(await first.decide(request.id, 'allow'), 401);
  a.revoked = false;
  assert.equal(await first.decide(request.id, 'allow'), 204);
  checkReport(await month, Number(request.through.slice(-2)));
  const repeated = first.report('month');
  const fresh = await next(first);
  assert.notEqual(fresh.id, request.id);
  assert.equal(await first.decide(request.id, 'allow'), 409);
  assert.equal(await first.decide(fresh.id, 'deny'), 204);
  const denied = await repeated;
  assert.ok(denied.isError && !denied.structuredContent);
  assert.deepEqual(await first.pending(), []);

  t.mock.timers.setTime(start + 301_000);
  try {
    const expired = await local(resource, {
      method: 'POST', headers: { authorization: 'Bearer ' + grant.access_token, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(expired.status, 401);
  } finally {
    t.mock.timers.reset();
  }
});
