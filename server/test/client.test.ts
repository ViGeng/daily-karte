import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Card } from 'daily-karte';
import { ServiceError, scopes, tools } from '../src/contracts.ts';
import type { Capture, Failure, Principal, Review, Tool } from '../src/contracts.ts';
import { createHttpServer } from '../src/http.ts';
import { MemoryApprovals } from '../src/policy/index.ts';
import { MemoryJournal } from '../src/store/index.ts';

process.env.TZ = 'Europe/Berlin';
const day = { date: '2026-01-15' };
const now = Date.parse('2026-01-15T12:00:00+01:00');
const alice: Principal = { uid: 'synthetic-alice', clientId: 'test-client', scopes: Object.values(scopes) };
const bob: Principal = { ...alice, uid: 'synthetic-bob' };
const blocked: Principal = { ...alice, clientId: 'blocked-client', uid: 'synthetic-blocked', policy: { get_summary: 'deny' } };
const reading: Card = { id: 'card-book', name: 'Reading', duration: 30, color: 'sage', icon: 'book' };
const lunch: Card = { id: 'card-meal', name: 'Lunch', duration: 15, color: 'blue', icon: 'utensils' };
const gym: Card = { id: 'card-gym', name: 'Exercise', duration: 60, color: 'rose', icon: 'dumbbell' };
const week = { period: 'week', from: '2026-01-12', through: '2026-01-18' };
const month = { period: 'month', from: '2026-01-01', through: '2026-01-31' };
const weeklyReview: Review = { action: 'get_period_summary', arguments: week };

function expectedReport(period: typeof week, count: number, totalMinutes: number) {
  const first = Number(period.from.slice(-2));
  const size = Number(period.through.slice(-2)) - first + 1;
  const days = Array.from({ length: size }, (_, i) => {
    const date = '2026-01-' + String(first + i).padStart(2, '0');
    return { date, count: date === day.date ? count : 0, totalMinutes: date === day.date ? totalMinutes : 0 };
  });
  return { ...period, count, totalMinutes, days };
}

async function fixture(t: TestContext) {
  const approvals = new MemoryApprovals();
  const journal = new MemoryJournal({
    [alice.uid]: { cards: [lunch, reading], entries: [] },
    [bob.uid]: { cards: [gym], entries: [] },
  });
  const server = createHttpServer({
    journal, approvals, clock: () => now,
    identity: {
      async verify(authorization) {
        const caller = [alice, bob, blocked].find(user => authorization === `Bearer ${user.uid}`);
        if (!caller) throw new ServiceError('UNAUTHENTICATED');
        return caller;
      },
    },
  });
  const clients: Client[] = [];
  t.after(async () => {
    try {
      await Promise.all(clients.map(client => client.close()));
    } finally {
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    }
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);

  async function connect(user: Principal) {
    const client = new Client({ name: user.clientId, version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${user.uid}` } },
    }));
    return client;
  }
  return { connect, approvals };
}

async function call(client: Client, name: Tool, args: Record<string, unknown>, error?: Failure) {
  const result = await client.callTool({ name, arguments: args });
  const response = JSON.stringify(result);
  assert.doesNotMatch(response, /private-note-/);
  if (name === 'get_period_summary') {
    assert.doesNotMatch(response, /entryId|cardId|card-book|card-meal|card-gym|nextCursor|"(?:id|start|end|note|duration)"/);
  }
  if (error) {
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    const message = result.content.map(block => {
      assert.equal(block.type, 'text');
      return block.text;
    }).join(' ');
    assert.match(message, new RegExp(`\\b${error}\\b`));
    assert.match(message.replace(error, ''), /[a-z]{3}/i);
    assert.doesNotMatch(response, /card-book|card-meal|card-gym|entryId|cardId|totalMinutes|synthetic-/);
    assert.doesNotMatch(message, /[{}]|\b(?:30|60)\b|\d{10,}/);
    return;
  }
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.ok(result.structuredContent && typeof result.structuredContent === 'object');
  return result.structuredContent;
}

async function record(client: Client, capture: Capture, merged = false) {
  const receipt = await call(client, 'record_activity', capture);
  assert.ok(receipt && 'entryId' in receipt && typeof receipt.entryId === 'string' && receipt.entryId.length > 0);
  assert.deepEqual(receipt, { entryId: receipt.entryId, merged });
  return receipt.entryId;
}

test('A client resolves a card and retries a capture without duplicating it or sharing approval.', async t => {
  const { connect, approvals } = await fixture(t);
  const first = await connect(alice);
  const second = await connect(bob);
  const discovery = await first.listTools();
  assert.deepEqual(discovery.tools.map(tool => tool.name).sort(), [...tools].sort());
  assert.ok(!discovery.tools.some(tool => tool.name === 'get_activities'));
  await assert.rejects(first.callTool({ name: 'get_activities', arguments: day }), /not found/i);
  const list = await call(first, 'list_cards', {});
  assert.ok(list && 'cards' in list && Array.isArray(list.cards));
  assert.equal(list.cards.length, 2);
  const card = list.cards.find(item => item.name === reading.name);
  assert.deepEqual(card, { id: reading.id, name: reading.name, duration: 30 });
  assert.deepEqual(await call(second, 'list_cards', {}), {
    cards: [{ id: gym.id, name: gym.name, duration: gym.duration }],
  });

  const capture = { operationId: 'capture-1', cardId: card.id, note: 'private-note-alice' };
  const id = await record(first, capture);
  assert.equal(await record(first, capture), id);
  await call(first, 'record_activity', { ...capture, durationMinutes: 45 }, 'CONFLICT');
  await record(second, { ...capture, cardId: gym.id, note: 'private-note-bob' });
  assert.deepEqual(await call(first, 'get_summary', day), { count: 1, totalMinutes: 30 });
  const restricted = await connect(blocked);
  await call(restricted, 'get_summary', day, 'DENIED');
  await call(restricted, 'get_period_summary', { period: 'week', ...day }, 'DENIED');

  const query = { period: 'week', ...day };
  await call(first, 'get_period_summary', query, 'APPROVAL_REQUIRED');
  approvals.grant(alice, weeklyReview, 60_000);
  await call(second, 'get_period_summary', query, 'APPROVAL_REQUIRED');
  await call(first, 'get_period_summary', { period: 'month', ...day }, 'APPROVAL_REQUIRED');
  await call(first, 'get_period_summary', { period: 'week', date: '2026-01-19' }, 'APPROVAL_REQUIRED');
  assert.deepEqual(await call(first, 'get_period_summary', { period: 'week' }), expectedReport(week, 1, 30));
  await call(first, 'get_period_summary', query, 'APPROVAL_REQUIRED');
  approvals.grant(bob, weeklyReview, 60_000);
  assert.deepEqual(await call(second, 'get_period_summary', query), expectedReport(week, 1, 60));
});

test('Summaries count overlapping cards on their local end date and give point events no minutes.', async t => {
  const { connect, approvals } = await fixture(t);
  const client = await connect(alice);
  await record(client, { operationId: 'overnight', cardId: reading.id, endTime: '2026-01-15T00:10:00+01:00' });
  await record(client, { operationId: 'overlap', cardId: lunch.id, endTime: '2026-01-15T00:15:00+01:00' });
  await record(client, { operationId: 'point', cardId: reading.id, durationMinutes: null });
  assert.deepEqual(await call(client, 'get_summary', { date: '2026-01-14' }), { count: 0, totalMinutes: 0 });
  assert.deepEqual(await call(client, 'get_summary', day), { count: 3, totalMinutes: 45 });
  approvals.grant(alice, { action: 'get_period_summary', arguments: month }, 60_000);
  const result = await call(client, 'get_period_summary', { period: 'month' });
  assert.deepEqual(result, expectedReport(month, 3, 45));
});

test('A changed merge preview requires fresh approval and never returns prior notes.', async t => {
  const { connect, approvals } = await fixture(t);
  const client = await connect(alice);
  const consume = t.mock.method(approvals, 'consume');
  async function review(capture: Capture) {
    const index = consume.mock.callCount();
    await call(client, 'record_activity', capture, 'APPROVAL_REQUIRED');
    const request = consume.mock.calls[index]?.arguments[1];
    assert.ok(request && request.action === 'merge_activity');
    approvals.grant(alice, request, 60_000);
    return request;
  }

  await record(client, {
    operationId: 'original', cardId: reading.id, endTime: '2026-01-15T10:00:00+01:00', note: 'private-note-original',
  });
  const pending = { operationId: 'pending', cardId: reading.id, endTime: '2026-01-15T10:15:00+01:00' };
  const intervening = { operationId: 'intervening', cardId: reading.id, endTime: '2026-01-15T10:10:00+01:00' };
  const original = await review(pending);
  await review(intervening);
  await record(client, intervening, true);
  assert.notDeepEqual(await review(pending), original);
  assert.deepEqual(await call(client, 'get_summary', day), { count: 1, totalMinutes: 40 });
  const id = await record(client, pending, true);
  assert.equal(await record(client, pending, true), id);
  assert.deepEqual(await call(client, 'get_summary', day), { count: 1, totalMinutes: 45 });
});
