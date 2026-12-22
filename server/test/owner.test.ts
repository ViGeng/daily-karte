import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { createOwnerServer } from '../src/owner.ts';

test('Only a current owner session can view or decide a report on the separate review listener.', async t => {
  const project = 'demo-daily-karte';
  const owner = {
    uid: 'owner-a', sub: 'owner-a', aud: project, iss: 'https://securetoken.google.com/' + project,
    firebase: { sign_in_provider: 'google.com' },
  };
  const id = randomUUID();
  const list = t.mock.fn(async (_uid: string) => []);
  const decide = t.mock.fn(async (_uid: string, _id: string, _decision: 'allow' | 'deny') => true);
  const verifier = t.mock.fn(async (value: string, checkRevoked: true) => {
    if (!checkRevoked) throw new Error('Revocation must be checked.');
    switch (value) {
      case 'owner': return owner;
      case 'other-project': return { ...owner, aud: 'other' };
      case 'wrong-issuer': return { ...owner, iss: 'https://other.example' };
      case 'mismatch': return { ...owner, sub: 'owner-b' };
      case 'anonymous': return { ...owner, firebase: { sign_in_provider: 'anonymous' } };
      default: throw new Error('This private failure must stay off the wire.');
    }
  });
  const server = createOwnerServer({ list, decide }, { verifyIdToken: verifier }, project);
  t.after(() => server[Symbol.asyncDispose]());
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const pending = base + '/review/pending';
  for (const value of ['', 'mcp', 'other-project', 'wrong-issuer', 'mismatch', 'anonymous', 'revoked']) {
    const r = await fetch(pending, { headers: value ? { authorization: 'Bearer ' + value } : {} });
    assert.equal(r.status, 401);
    assert.equal(await r.text(), '');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('access-control-allow-origin'), null);
  }
  const headers = { authorization: 'Bearer owner', 'content-type': 'application/json' };
  assert.equal((await fetch(pending + '?uid=owner-b', { headers })).status, 404);
  assert.equal((await fetch(base + '/mcp', { headers })).status, 404);
  assert.equal((await fetch(pending, { headers: { ...headers, origin: 'https://other.example' } })).status, 403);
  assert.equal((await fetch(base + '/review/decision', { headers })).status, 405);
  assert.equal(list.mock.callCount(), 0);
  const r = await fetch(pending, { headers });
  assert.deepEqual(await r.json(), { pending: [] });
  assert.deepEqual(list.mock.calls[0].arguments, [owner.uid]);
  function post(body: string, extra = {}) {
    return fetch(base + '/review/decision', { method: 'POST', headers: { ...headers, ...extra }, body });
  }
  const choice = { id, decision: 'allow' };
  const body = JSON.stringify(choice);
  assert.equal((await post(body, { origin: 'https://wrong.example' })).status, 403);
  assert.equal((await post(body, { authorization: 'Bearer mcp' })).status, 401);
  assert.equal((await post(body, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post(' '.repeat(1025))).status, 413);
  for (const invalid of ['{', '{}', JSON.stringify({ ...choice, uid: 'owner-b' }),
    JSON.stringify({ ...choice, from: '2025-01-01' }), JSON.stringify({ id, decision: 'always' })]) {
    assert.equal((await post(invalid)).status, 400);
  }
  assert.equal(decide.mock.callCount(), 0);
  assert.equal((await post(body, { origin: base })).status, 204);
  assert.deepEqual(decide.mock.calls[0].arguments, [owner.uid, id, 'allow']);
  decide.mock.mockImplementation(async () => { throw new Error('Sensitive database detail.'); });
  const error = await post(body);
  assert.equal(error.status, 503);
  assert.equal(await error.text(), '');
});
