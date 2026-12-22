import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createOwnerHandler } from '../src/owner.ts';

test('The hosted review page isolates decisions by origin and by verified Google account.', async t => {
  const project = 'demo-daily-karte';
  const origin = 'https://review.example';
  const host = new URL(origin).host;
  const id = randomUUID();
  const report = {
    id, period: 'week' as const, clientId: 'client', from: '2026-12-21', through: '2026-12-27',
    expiresAt: Date.now() + 60_000,
  };
  const queue = {
    list: t.mock.fn(async (uid: string) => uid === 'owner' ? [report] : []),
    decide: t.mock.fn(async (uid: string, value: string, _decision: 'allow' | 'deny') =>
      uid === 'owner' && value === id),
  };
  const auth = {
    async verifyIdToken(value: string, checkRevoked: true) {
      if (!checkRevoked || !['owner', 'other', 'password'].includes(value)) throw new Error();
      return {
        aud: project, iss: 'https://securetoken.google.com/' + project, uid: value, sub: value,
        firebase: { sign_in_provider: value === 'password' ? value : 'google.com' },
      };
    },
  };
  for (const invalid of ['https://review.example/path', 'http://review.example']) {
    assert.throws(() => createOwnerHandler(queue, auth, project, invalid));
  }
  const server = createServer(createOwnerHandler(queue, auth, project, origin));
  t.after(() => server[Symbol.asyncDispose]());
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  async function send(path: string, headers = {}, body?: string) {
    const req = request({ host: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST',
      headers: { host, 'content-type': 'application/json', ...headers } });
    req.end(body);
    const [res] = await once(req, 'response');
    let text = '';
    for await (const chunk of res) text += chunk;
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    return { status: res.statusCode, headers: res.headers, text };
  }
  const page = await send('/review');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  const csp = page.headers['content-security-policy'];
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  const nonce = page.text.match(/<script nonce="([^"]+)"/)?.[1];
  assert.ok(nonce && csp.includes("script-src 'nonce-" + nonce + "'"));
  assert.ok(!(await send('/review')).text.includes(nonce));
  assert.equal((await send('/review', { host: 'other.example' })).status, 403);
  assert.equal((await send('/review?allow=true')).status, 404);
  assert.equal((await send('/review', { origin }, '{}')).status, 405);
  const pending = '/review/pending';
  const decide = '/review/decision';
  const owner = { authorization: 'Bearer owner' };
  const other = { authorization: 'Bearer other' };
  const body = JSON.stringify({ id, decision: 'deny' });
  assert.equal((await send(pending, { ...owner, origin: 'https://other.example' })).status, 403);
  for (const authorization of ['', 'Bearer mcp', 'Bearer password']) {
    assert.equal((await send(pending, { authorization })).status, 401);
    assert.equal((await send(decide, { origin, authorization }, body)).status, 401);
  }
  for (const headers of [owner, { ...owner, origin: 'null' }, { ...owner, origin: 'https://other.example' }]) {
    assert.equal((await send(decide, headers, body)).status, 403);
  }
  assert.equal(queue.list.mock.callCount(), 0);
  assert.equal(queue.decide.mock.callCount(), 0);
  assert.deepEqual(JSON.parse((await send(pending, other)).text), { pending: [] });
  assert.deepEqual(JSON.parse((await send(pending, owner)).text), { pending: [report] });
  assert.equal((await send(decide, { ...other, origin }, body)).status, 409);
  assert.equal((await send(decide, { ...owner, origin }, body)).status, 204);
  assert.deepEqual(queue.decide.mock.calls[1].arguments, ['owner', id, 'deny']);
});
