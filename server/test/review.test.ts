import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createEntry, type Card } from 'daily-karte';
import { createResource } from '../src/access/resource.ts';
import { execute } from '../src/application.ts';
import { scopes, tools, type Review } from '../src/contracts.ts';
import { dayFor } from '../src/domain/index.ts';
import { createHttpServer } from '../src/http.ts';
import { requireAccess } from '../src/policy/index.ts';
import { terminalReview } from '../src/review.ts';
import { MemoryJournal } from '../src/store/index.ts';

const caller = { uid: 'demo', clientId: 'local-client', scopes: Object.values(scopes) };
const date = '2026-03-29';
const day = dayFor(date);
const now = day.until - 1;
const card: Card = { id: 'walk', name: 'Walk', icon: 'book', color: 'sage', duration: 30 };
const week = { period: 'week', from: '2026-03-23', through: date };
const month = { period: 'month', from: '2026-03-01', through: '2026-03-31' };
const request: Review = { action: 'get_period_summary', arguments: week };

function setup(timeoutMs = 3000) {
  const input = new PassThrough();
  const output = new PassThrough();
  const approvals = terminalReview(input, output, timeoutMs);
  return { input, output, approvals };
}

test('Interactive mode refuses input redirected from a file or another process.', () => {
  const result = spawnSync(process.execPath, ['src/demo.ts', '--review'], { encoding: 'utf8', timeout: 3000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires a local terminal/);
});

test('The host denies late, concurrent, disconnected and mismatched decisions.', async t => {
  const { input, output, approvals } = setup();
  t.after(() => approvals.close());
  const first = requireAccess(caller, request, approvals);
  assert.match(output.read().toString(), /allow 1/);
  await assert.rejects(requireAccess(caller, request, approvals), { code: 'DENIED' });
  input.write('allow 1\n');
  await first;
  const second = requireAccess(caller, request, approvals);
  input.write('allow 1\n');
  await assert.rejects(second, { code: 'DENIED' });
  const control = new AbortController();
  const aborted = requireAccess(caller, request, approvals, control.signal);
  control.abort();
  await assert.rejects(aborted, { code: 'DENIED' });
  const last = requireAccess(caller, request, approvals);
  input.end();
  await assert.rejects(last, { code: 'DENIED' });
  await assert.rejects(requireAccess(caller, request, approvals), { code: 'DENIED' });
  const short = setup(15);
  t.after(() => short.approvals.close());
  await assert.rejects(requireAccess(caller, request, short.approvals), { code: 'DENIED' });
});

test('Invalid periods and attempts to request details cannot prompt the owner or reach storage.', async t => {
  const journal = new MemoryJournal({});
  const summary = t.mock.method(journal, 'summary');
  const consume = t.mock.fn(() => true);
  for (const args of [
    {}, { date }, { period: 'day' }, { period: 'year' }, { period: 'week', date: '2026-02-29' },
    { period: 'month', from: '2026-01-01', through: '2026-12-31' },
    { period: 'week', limit: 5 }, { period: 'month', cursor: { id: 'other', end: now } },
    { period: 'month', approved: true }, { period: 'week', includeEntries: true },
  ]) {
    await assert.rejects(execute({ journal, approvals: { consume } }, caller, 'get_period_summary', args),
      { code: 'INVALID_INPUT' });
  }
  assert.equal(summary.mock.callCount(), 0);
  assert.equal(consume.mock.callCount(), 0);
});

test('A pending report keeps the original Berlin calendar period across midnight.', async t => {
  const journal = new MemoryJournal({});
  const summary = t.mock.method(journal, 'summary');
  let time = Date.parse('2026-03-31T23:59:59+02:00');
  const reviews: Review[] = [];
  const app = {
    journal, clock: () => time,
    approvals: {
      async consume(_caller: unknown, review: Review) {
        reviews.push(review);
        time += 2000;
        return true;
      },
    },
  };
  await execute(app, caller, 'get_period_summary', { period: 'month' });
  assert.deepEqual(reviews, [{ action: 'get_period_summary', arguments: month }]);
  assert.equal(summary.mock.callCount(), 31);
  assert.equal(summary.mock.calls[30].arguments[1].date, '2026-03-31');
  await execute(app, caller, 'get_period_summary', { period: 'month' });
  assert.deepEqual(reviews[1], {
    action: 'get_period_summary', arguments: { period: 'month', from: '2026-04-01', through: '2026-04-30' },
  });
  assert.equal(summary.mock.calls[31].arguments[1].date, '2026-04-01');
});

test('The SDK needs one decision per report and rechecks the link before any daily aggregate.', {
  timeout: 10_000,
}, async t => {
  const { input, output, approvals } = setup();
  const entries = Array.from({ length: 11 }, (_, i) =>
    createEntry(card, { now, end: now - i * 60_000, note: 'hidden note' }));
  const journal = new MemoryJournal({ demo: { cards: [card], entries } });
  const summary = t.mock.method(journal, 'summary');
  const readAll = t.mock.method(journal, 'entries');
  let linked = true;
  const resource = createResource({
    resource: 'https://journal.example/mcp', issuer: 'https://issuer.example',
    jwksUrl: 'https://issuer.example/jwks', lookup: async () => linked ? caller.uid : undefined,
    verifyClaims: async () => ({
      iss: 'https://issuer.example', aud: 'https://journal.example/mcp', sub: 'synthetic',
      client_id: caller.clientId, exp: Math.floor(Date.now() / 1000) + 60, scope: scopes.get_period_summary,
    }),
  });
  const server = createHttpServer({ journal, resource, approvals });
  const client = new Client({ name: caller.clientId, version: '1' });
  t.after(async () => {
    approvals.close();
    await client.close();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer fixture' } },
  });
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), [...tools].sort());
  assert.equal((await fetch(base + '/approve', { method: 'POST' })).status, 404);

  async function ask(range: typeof week, expected: number, reply: string, unlink = false) {
    const prompt = once(output, 'data', { signal: AbortSignal.timeout(2000) });
    const result = client.callTool({ name: 'get_period_summary', arguments: { period: range.period, date } });
    const text = String((await prompt)[0]);
    assert.match(text, /"account":"demo","client":"local-client","action":"get_period_summary"/);
    for (const [field, value] of Object.entries(range)) assert.ok(text.includes('"' + field + '":"' + value + '"'));
    assert.doesNotMatch(text, /hidden note|cursor|limit/);
    assert.equal(summary.mock.callCount(), expected);
    if (unlink) linked = false;
    input.write(reply + '\n');
    return result;
  }

  const denied = await ask(week, 0, 'deny 1');
  assert.match(JSON.stringify(denied.content), /DENIED/);
  assert.equal(denied._meta?.['mcp/www_authenticate'], undefined);
  const first = await ask(week, 0, 'allow 2');
  const second = await ask(month, 7, 'allow 3');
  for (const [result, range, size] of [[first, week, 7], [second, month, 31]] as const) {
    const start = Number(range.from.slice(-2));
    const days = Array.from({ length: size }, (_, i) => {
      const current = '2026-03-' + String(start + i).padStart(2, '0');
      return { date: current, count: current === date ? 11 : 0, totalMinutes: current === date ? 330 : 0 };
    });
    assert.deepEqual(result.structuredContent, { ...range, count: 11, totalMinutes: 330, days });
    assert.doesNotMatch(JSON.stringify(result), /hidden note|cardId|entryId|walk|duration|nextCursor/);
  }
  const revoked = await ask(week, 38, 'allow 4', true);
  assert.match(JSON.stringify(revoked.content), /UNAUTHENTICATED/);
  assert.equal(summary.mock.callCount(), 38);
  assert.equal(readAll.mock.callCount(), 0);
});

test('The merge review displays its impact without notes and freezes an implicit end time.', async t => {
  const { input, output, approvals } = setup();
  t.after(() => approvals.close());
  let time = now;
  const previous = createEntry(card, { now, end: now - 20 * 60_000, note: 'hidden history' });
  const journal = new MemoryJournal({ demo: { cards: [card], entries: [previous] } });
  const app = { journal, approvals, clock: () => time };
  const capture = { cardId: card.id, operationId: 'one', note: 'hidden input' };
  const prompt = once(output, 'data', { signal: AbortSignal.timeout(2000) });
  const result = execute(app, caller, 'record_activity', capture);
  const text = String((await prompt)[0]);
  assert.match(text, /"replaced":1,"resultMinutes":50/);
  assert.doesNotMatch(text, /hidden|versions/);
  assert.ok(text.includes(new Date(now).toISOString()));
  time += 60_000;
  input.write('allow 1\n');
  const receipt = await result;
  assert.ok('merged' in receipt && receipt.merged);
  assert.deepEqual(await execute(app, caller, 'record_activity', capture), receipt);
  assert.equal((await journal.entries(caller.uid, day))[0].end, now);
});
