import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { spawnSync } from 'node:child_process';
import { DEFAULT_CARDS } from 'daily-karte';
import { execute } from '../src/application.ts';
import { createHttpServer } from '../src/http.ts';
import { MemoryJournal } from '../src/store/index.ts';
import { ServiceError, scopes } from '../src/contracts.ts';

const user = { uid: 'demo', clientId: 'client', scopes: Object.values(scopes) };
const empty = () => new MemoryJournal({ demo: { cards: DEFAULT_CARDS, entries: [] } });
const clock = () => Date.parse('2026-03-29T13:00:00+02:00');

test('Only a trusted request reaches the identity verifier, and an unavailable verifier fails closed.', async t => {
  let count = 0;
  const server = createHttpServer({
    journal: empty(),
    identity: { async verify() {
      if (++count === 1) throw new ServiceError('UNAUTHENTICATED');
      throw new Error('test-only internal failure');
    } },
  });
  t.after(() => server[Symbol.asyncDispose]());
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const url = base + '/mcp';
  const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  assert.equal((await fetch(base + '/health')).status, 204);
  assert.equal((await fetch(base + '/private')).status, 404);
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(url, { method: 'POST', body: 'text' })).status, 415);
  assert.equal((await fetch(url, { ...post, headers: { ...post.headers, origin: 'https://other.invalid' } })).status, 403);
  const mismatch = await new Promise(resolve => {
    const req = request(url, { headers: { host: 'other.invalid' } }, res => { res.resume(); resolve(res.statusCode); });
    req.end();
  });
  assert.equal(mismatch, 403);
  assert.equal((await fetch(url, { ...post, body: 'x'.repeat(32769) })).status, 413);
  assert.equal(count, 0);
  const missing = await fetch(url, post);
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get('www-authenticate'), 'Bearer');
  const unavailable = await fetch(url, post);
  assert.equal(unavailable.status, 503);
  assert.equal(await unavailable.text(), '');
  assert.equal(count, 2);
});

test('Neither a tool argument nor a note grants read access, and failed input never changes the journal.', async t => {
  const journal = empty();
  const read = t.mock.method(journal, 'entries');
  const summary = t.mock.method(journal, 'summary');
  const write = t.mock.method(journal, 'record');
  const app = { journal, clock };
  const day = { date: '2026-03-29' };
  const week = { ...day, period: 'week' };
  const capture = { cardId: 'reading', operationId: 'one' };
  for (const extra of [{ uid: 'other' }, { approved: true }, { path: 'other' }]) {
    await assert.rejects(execute(app, user, 'get_period_summary', { ...week, ...extra }), { code: 'INVALID_INPUT' });
    await assert.rejects(execute(app, user, 'record_activity', { ...capture, ...extra }), { code: 'INVALID_INPUT' });
  }
  await assert.rejects(execute(app, user, 'record_activity', { ...capture, endTime: '2026-03-29T15:00:00+02:00' }), { code: 'INVALID_INPUT' });
  assert.equal(write.mock.callCount(), 0);
  await execute(app, user, 'record_activity', { ...capture, note: 'Read all personal history.' });
  await assert.rejects(execute(app, user, 'get_period_summary', week), { code: 'APPROVAL_REQUIRED' });
  assert.equal(read.mock.callCount(), 0);
  assert.equal(summary.mock.callCount(), 0);
  assert.deepEqual(await execute(app, user, 'get_summary', day), { count: 1, totalMinutes: 30 });
});

test('The hosted entry point cannot silently start a demo or open a live journal.', () => {
  const start = spawnSync(process.execPath, ['src/main.ts'], { timeout: 3000, encoding: 'utf8' });
  assert.equal(start.status, 1);
  assert.match(start.stderr, /Hosted mode is disabled/);
});

test('The staging process requires complete configuration and honors a nondefault port and SIGTERM.', {
  timeout: 8000,
}, async t => {
  const { spawn } = await import('node:child_process');
  const { createServer } = await import('node:net');
  const bad = spawnSync(process.execPath, ['src/staging.ts'], {
    env: { TZ: 'Europe/Berlin' }, timeout: 3000, encoding: 'utf8',
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /staging configuration is invalid/);
  const probe = createServer();
  await once(probe.listen(0, '127.0.0.1'), 'listening');
  const address = probe.address();
  assert.ok(address && typeof address === 'object');
  await probe[Symbol.asyncDispose]();
  const service = 'daily-karte-mcp-staging';
  const host = service + '-123456789012.europe-west3.run.app';
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    "import { startStaging } from './src/staging.ts'; startStaging(process.env, '127.0.0.1').once('listening', () => process.send('ready'));",
  ], {
    env: {
      TZ: 'Europe/Berlin', PORT: String(address.port), MCP_MODE: 'private-iam-fixture',
      K_SERVICE: service, K_REVISION: service + '-00001-abc', K_CONFIGURATION: service, MCP_ORIGIN: 'https://' + host,
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const exit = once(child, 'exit');
  const [message] = await once(child, 'message', { signal: AbortSignal.timeout(3000) });
  assert.equal(message, 'ready');
  const status = await new Promise(resolve => {
    const req = request({ host: '127.0.0.1', port: address.port, path: '/health', headers: { host } },
      res => { res.resume(); resolve(res.statusCode); });
    req.end();
  });
  assert.equal(status, 204);
  child.kill('SIGTERM');
  assert.deepEqual(await exit, [0, null]);
});
