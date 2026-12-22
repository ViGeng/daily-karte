import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { signInPage } from '../src/access/signin.ts';
import { execute } from '../src/application.ts';
import { scopes, type Principal } from '../src/contracts.ts';
import { hostedSettings } from '../src/hosted.ts';
import { createHttpServer } from '../src/http.ts';
import { HostedApprovals } from '../src/policy/captures.ts';
import { MemoryJournal } from '../src/store/index.ts';

const service = 'daily-karte-mcp-journal';
const origin = 'https://' + service + '-123.europe-west3.run.app';
const caller: Principal = {
  uid: 'synthetic', clientId: 'client', scopes: Object.values(scopes),
  policy: { record_activity: 'ask', get_period_summary: 'ask', merge_activity: 'deny' },
  currentWeekOnly: true, summaryTodayOnly: true,
};

test('The journal requires a pinned service, explicit ownership, bounded quota and explicit write policy.', () => {
  const env = {
    K_SERVICE: service, K_CONFIGURATION: service, K_REVISION: service + '-00001-local',
    MCP_ORIGIN: origin, MCP_MODE: 'owner-journal', MCP_FIREBASE_PROJECT: 'demo-daily-karte',
    MCP_OWNER_UID: caller.uid, MCP_REQUESTS_PER_MINUTE: '30',
    MCP_RECORDING: 'review', PORT: '8302', TZ: 'Europe/Berlin',
  };
  assert.deepEqual(hostedSettings(env).allowedUids, [caller.uid]);
  assert.equal(hostedSettings(env).readOnly, false);
  assert.equal(hostedSettings({ ...env, MCP_RECORDING: 'disabled' }).readOnly, true);
  for (const key of Object.keys(env)) assert.throws(() => hostedSettings({ ...env, [key]: '' }));
  for (const override of [
    { MCP_MODE: 'chatgpt-sample' }, { MCP_RECORDING: 'allow' },
    { MCP_REQUESTS_PER_MINUTE: '0' }, { MCP_REQUESTS_PER_MINUTE: '601' }, { MCP_OWNER_UID: 'other/account' },
    { FIRESTORE_EMULATOR_HOST: '' }, { FIREBASE_AUTH_EMULATOR_HOST: '' },
    { MCP_ORIGIN: origin + '.invalid' }, { K_REVISION: 'other-revision' },
  ]) assert.throws(() => hostedSettings({ ...env, ...override }));
});

test('Journal consent lists only requested permissions and cannot render extra markup.', () => {
  const nonce = randomBytes(18).toString('base64url');
  const render = (requested: string[]) => signInPage('demo-daily-karte', nonce, 'consent', { requested });
  assert.doesNotMatch(render([scopes.list_cards]), /sample cards|preview an activity|monthly report/);
  const page = render([scopes.record_activity, scopes.get_period_summary]);
  assert.match(page, /preview an activity without saving it/);
  assert.match(page, /approve each monthly report/);
  assert.doesNotMatch(page, /sample cards|list your card names/);
  assert.throws(() => render([]));
  assert.throws(() => render(['<script>']));
  assert.throws(() => render([scopes.merge_activity]));
});

test('Week access never grants the right to run a month or bypass a missing scope.', async () => {
  const journal = new MemoryJournal({});
  const clock = () => Date.parse('2026-03-29T13:00:00+02:00');
  const week = (who: Principal, date: string) => execute({ journal, clock }, who, 'get_period_summary', { period: 'week', date });
  const denied = { code: 'DENIED' };
  const ask = { code: 'APPROVAL_REQUIRED' };
  await week(caller, '2026-03-23');
  await assert.rejects(week(caller, '2026-03-22'), denied);
  await assert.rejects(week(caller, '2026-03-30'), denied);
  await assert.rejects(week({ ...caller, scopes: [scopes.get_summary] }, '2026-03-29'), denied);
  await assert.rejects(week({ ...caller, policy: { get_period_summary: 'deny' } }, '2026-03-29'), denied);
  await assert.rejects(week({ ...caller, policy: { get_summary: 'deny' } }, '2026-03-29'), denied);
  await assert.rejects(execute({ journal, clock }, caller, 'get_period_summary', { period: 'month' }), ask);
});

test('The independent review can approve one monthly report, never a capture or a week.', async () => {
  const preview = { action: 'get_period_summary' as const, arguments: {
    period: 'month', from: '2026-03-01', through: '2026-03-31',
  } };
  const queue = new HostedApprovals(1000);
  await assert.rejects(queue.consume(caller, { action: 'record_activity', arguments: {} }), { code: 'DENIED' });
  await assert.rejects(queue.consume(caller, { action: 'get_period_summary', arguments: {
    period: 'week', from: '2026-03-23', through: '2026-03-29',
  } }), { code: 'DENIED' });
  const controller = new AbortController();
  const aborted = assert.rejects(queue.consume(caller, preview, controller.signal), { code: 'DENIED' });
  const [item] = await queue.list(caller.uid);
  assert.equal(await queue.decide('other', item.id, 'allow'), false);
  await assert.rejects(queue.consume(caller, preview), { code: 'DENIED' });
  controller.abort();
  await aborted;
  assert.equal(await queue.decide(caller.uid, item.id, 'allow'), false);
  const pending = queue.consume(caller, preview);
  const [next] = await queue.list(caller.uid);
  assert.notEqual(next.id, item.id);
  const decisions = await Promise.all(['allow', 'deny'].map(choice =>
    queue.decide(caller.uid, next.id, choice as 'allow' | 'deny')));
  assert.deepEqual(decisions, [true, false]);
  assert.equal(await pending, true);
  const fast = new HostedApprovals(10);
  await assert.rejects(fast.consume(caller, preview), { code: 'DENIED' });
  assert.deepEqual(await fast.list(caller.uid), []);
});

test('An exhausted owner receives HTTP 429 before any journal access.', async t => {
  const journal = new MemoryJournal({});
  const cards = t.mock.method(journal, 'cards');
  const server = createHttpServer({ identity: { async verify() { return caller; } }, journal,
    async takeRequest(uid) { assert.equal(uid, caller.uid); return false; } });
  t.after(() => server[Symbol.asyncDispose]());
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const response = await fetch('http://127.0.0.1:' + addr.port + '/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'list_cards', arguments: {} }, id: randomUUID() }),
  });
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get('retry-after')) > 0);
  assert.equal(cards.mock.callCount(), 0);
});
