import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Card } from 'daily-karte';
import { createJournalApplication, execute, type JournalApplication, type Services } from '../src/application.ts';
import { scopes, ServiceError, type Principal, type Tool } from '../src/contracts.ts';
import { createTools } from '../src/mcp.ts';
import { ChatDrafts } from '../src/policy/drafts.ts';
import { MemoryApprovals } from '../src/policy/index.ts';
import { MemoryJournal } from '../src/store/index.ts';

const owner: Principal = {
  uid: 'demo', clientId: 'client', linkId: 'linked', scopes: Object.values(scopes),
  policy: { record_activity: 'ask', get_period_summary: 'ask' }, summaryTodayOnly: true, currentWeekOnly: true,
};
const sample: Card = { id: 'walk', name: 'Walk', duration: 20, color: 'sage', icon: 'book' };
const capture = { cardId: sample.id, operationId: 'first' };
const clock = () => Date.parse('2025-03-30T22:30:00Z');
const month = { period: 'month', from: '2025-03-01', through: '2025-03-31' };
const review = { action: 'get_period_summary' as const, arguments: month };

function fixture(overrides: Partial<Services> = {}) {
  const approvals = new MemoryApprovals(clock);
  const journal = new MemoryJournal({ demo: { cards: [sample], entries: [] } });
  const services = { journal, approvals, clock, drafts: new ChatDrafts(), ...overrides };
  return { application: createJournalApplication(services, owner), services, approvals, journal };
}

async function adapter(t: TestContext, application: JournalApplication) {
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  const server = createTools(application, action => 'Missing ' + scopes[action], 'https://journal.example/review');
  const client = new Client({ name: 'synthetic', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(peer);
  await client.connect(transport);
  return client;
}

test('A direct call cannot bypass discovery restrictions, even with every scope.', async t => {
  const enabled: Tool[] = ['list_cards'];
  const { application, journal, services } = fixture({ tools: enabled });
  const client = await adapter(t, application);
  const writes = t.mock.method(journal, 'record');
  const reads = t.mock.method(journal, 'summary');
  const names = application.operations.map(op => op.name);
  assert.deepEqual(names, ['list_cards']);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), names);
  await assert.rejects(execute(services, owner, 'record_activity', capture), { code: 'DENIED' });
  await assert.rejects(services.drafts.preview(services, owner, capture), { code: 'DENIED' });
  enabled.push('record_activity');
  for (const name of ['preview_activity', 'record_activity', 'get_summary', 'get_period_summary'] as const) {
    await assert.rejects(application.execute(name, capture), { code: 'DENIED' });
    await assert.rejects(client.callTool({ name, arguments: capture }), /not found/i);
  }
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(reads.mock.callCount(), 0);
});

test('The client can confirm a direct preview and both interfaces recover the same receipt.', async t => {
  const { application } = fixture();
  const client = await adapter(t, application);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(),
    ['get_period_summary', 'get_summary', 'list_cards', 'preview_activity', 'record_activity']);
  for (const operation of application.operations) {
    const tool = tools.find(item => item.name === operation.name);
    assert.ok(tool);
    assert.equal(tool.annotations?.readOnlyHint, operation.readOnly);
    assert.deepEqual(tool._meta?.securitySchemes, [{ type: 'oauth2', scopes: [operation.scope] }]);
  }
  const save = tools.find(tool => tool.name === 'record_activity');
  assert.equal(save?.annotations?.destructiveHint, false);
  assert.ok(save?.inputSchema.required?.includes('previewId'));
  await assert.rejects(application.execute('record_activity', capture), { code: 'INVALID_INPUT' });
  const proposed = await application.execute('preview_activity', capture);
  assert.ok('preview' in proposed && proposed.preview);
  assert.deepEqual(await application.execute('get_summary', {}), { count: 0, totalMinutes: 0 });
  const saved = await client.callTool({ name: 'record_activity', arguments: proposed.preview });
  assert.ok(!saved.isError && saved.structuredContent);
  assert.deepEqual(await application.execute('record_activity', proposed.preview), saved.structuredContent);
  const recovered = await client.callTool({ name: 'preview_activity', arguments: capture });
  assert.deepEqual(recovered.structuredContent, saved.structuredContent);
  assert.deepEqual(await application.execute('get_summary', {}), { count: 1, totalMinutes: 20 });
});

test('Both interfaces use Berlin calendar boundaries and consume a monthly decision once.', async t => {
  const { application, approvals } = fixture();
  const client = await adapter(t, application);
  const args = { period: 'week' };
  const week = await application.execute('get_period_summary', args);
  assert.ok('from' in week && 'through' in week && week.from === '2025-03-31' && week.through === '2025-04-06');
  const sdk = await client.callTool({ name: 'get_period_summary', arguments: args });
  assert.deepEqual(sdk.structuredContent, week);
  await assert.rejects(application.execute('get_period_summary', { ...args, date: '2025-03-30' }), { code: 'DENIED' });
  await assert.rejects(application.execute('get_summary', { date: '2025-03-30' }), { code: 'DENIED' });
  const monthly = { period: 'month' };
  await assert.rejects(application.execute('get_period_summary', monthly), { code: 'APPROVAL_REQUIRED' });
  approvals.grant(owner, review, 60_000);
  const report = await application.execute('get_period_summary', monthly);
  assert.ok('days' in report && Array.isArray(report.days) && report.days.length === 31);
  const rejected = await client.callTool({ name: 'get_period_summary', arguments: monthly });
  assert.ok(rejected.isError && !rejected.structuredContent);
  assert.match(JSON.stringify(rejected.content), /APPROVAL_REQUIRED/);
});

test('A lost account link blocks data after review and after a read through either interface.', async t => {
  const { application, approvals, journal } = fixture({
    async beforeReadResponse() { throw new ServiceError('UNAUTHENTICATED'); },
  });
  const reads = t.mock.method(journal, 'summary');
  approvals.grant(owner, review, 60_000);
  const revoked = { code: 'UNAUTHENTICATED' };
  await assert.rejects(application.execute('get_period_summary', { period: 'month' }), revoked);
  assert.equal(reads.mock.callCount(), 0);
  await assert.rejects(application.execute('get_summary', {}), revoked);
  assert.equal(reads.mock.callCount(), 1);
  const client = await adapter(t, application);
  const result = await client.callTool({ name: 'get_summary', arguments: {} });
  assert.ok(result.isError && !result.structuredContent);
  assert.match(JSON.stringify(result.content), /UNAUTHENTICATED/);
  assert.equal(reads.mock.callCount(), 2);
});
