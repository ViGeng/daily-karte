import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import type { FetchLike } from '@modelcontextprotocol/client';
import { createHostedServer } from '../src/hosted.ts';
import { openLocalDatabase } from '../src/linked.ts';
import { clientId, connect, createChatGPTClient, listen, origin, resource } from './hosted-client.ts';

const projectId = 'demo-daily-karte';
const required = process.env.REQUIRE_AUTH_PILOT === '1';

type Grant = { access_token: string; refresh_token: string };

async function issued(response: Response): Promise<Grant> {
  assert.equal(response.status, 200);
  const grant = await response.json();
  assert.ok(typeof grant.access_token === 'string' && grant.access_token.length > 0);
  assert.ok(typeof grant.refresh_token === 'string' && grant.refresh_token.length > 0);
  assert.ok(grant.access_token !== grant.refresh_token);
  assert.ok(grant.scope === 'cards:read');
  assert.ok(grant.expires_in > 0 && grant.expires_in <= 300);
  return grant;
}

async function refused(response: Response) {
  assert.ok([400, 401].includes(response.status), 'The issuer must reject the request.');
  const result = await response.json();
  assert.ok(typeof result.error === 'string' && !result.access_token && !result.refresh_token);
}

async function blocked(local: FetchLike, grant: Grant) {
  const result = await local(resource, {
    method: 'POST', headers: { authorization: 'Bearer ' + grant.access_token, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(result.status, 401);
}

test('A signed ChatGPT grant survives a restart and rotates only for its active owner.', {
  skip: !process.env.FIRESTORE_EMULATOR_HOST && !required ? 'This test needs a loopback Firestore emulator.' : false,
  timeout: 40_000,
}, async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const uid = randomUUID();
  const login = randomUUID();
  const subject = createHash('sha256').update(JSON.stringify([origin, clientId, uid])).digest('hex');
  const db = openLocalDatabase();
  const user = db.collection('users').doc(uid);
  const records = db.collection('mcpOAuth').where('body.accountId', '==', subject);
  const { clientJwks, begin, refresh, revoke } = await createChatGPTClient();
  let activeOwner = uid;
  let validFrom = Math.floor(Date.now() / 1000) - 1;
  const auth = {
    async getUser(id: string) {
      assert.equal(id, uid);
      return {
        uid: activeOwner, disabled: false, emailVerified: true, providerData: [{ providerId: 'google.com' }],
        tokensValidAfterTime: new Date(validFrom * 1000).toUTCString(),
      };
    },
    async verifyIdToken(value: string, checkRevoked: true) {
      if (value !== login || !checkRevoked) throw new Error('Invalid local sign-in.');
      return {
        uid, sub: uid, aud: projectId, iss: 'https://securetoken.google.com/' + projectId,
        auth_time: Math.floor(Date.now() / 1000), email_verified: true, firebase: { sign_in_provider: 'google.com' },
      };
    },
  };
  const host = () => createHostedServer({
    origin, projectId, db, auth, clientJwks, allowedUids: [uid], requestsPerMinute: 120,
  });
  let server = await host();
  async function stop() {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  }
  t.after(async () => {
    t.mock.timers.reset();
    try {
      await stop();
      for (const query of [records, db.collection('mcpAccountLinks').where('uid', '==', uid)]) {
        for (const item of (await query.get()).docs) await item.ref.delete();
      }
      await db.recursiveDelete(user);
    } finally {
      await db.terminate();
    }
  });
  const card = { id: 'reading', name: 'Reading', duration: 25 };
  await user.collection('cards').doc(card.id).create({ ...card, icon: 'book', color: 'sage' });
  let local = await listen(server);
  const metadata = await (await local('/.well-known/oauth-authorization-server')).json();
  assert.ok(metadata.grant_types_supported.includes('refresh_token'));
  assert.ok(metadata.revocation_endpoint === origin + '/token/revocation');
  async function signIn() {
    const exchange = await begin('cards:read').signIn(local, login, 'Allow journal access');
    return issued(await exchange());
  }
  async function read(grant: Grant) {
    const client = await connect(local, grant.access_token);
    try {
      const tools = (await client.listTools()).tools.map(tool => tool.name).sort();
      assert.deepEqual(tools, ['get_period_summary', 'get_summary', 'list_cards', 'preview_activity', 'record_activity']);
      const result = await client.callTool({ name: 'list_cards', arguments: {} });
      assert.deepEqual(result.structuredContent, { cards: [card] });
    } finally {
      await client.close();
    }
  }
  async function checkStorage(...grants: Grant[]) {
    const snapshot = await records.get();
    assert.ok(!snapshot.empty);
    for (const row of snapshot.docs) {
      const stored = JSON.stringify([row.id, row.data()]);
      for (const grant of grants) {
        assert.ok(!stored.includes(grant.access_token) && !stored.includes(grant.refresh_token),
          'The database must not contain a raw bearer value.');
      }
    }
  }

  const original = await signIn();
  await checkStorage(original);
  await stop();
  server = await host();
  local = await listen(server);
  await read(original);
  t.mock.timers.setTime(start + 301_000);
  await blocked(local, original);
  const first = original.refresh_token;
  await refused(await refresh(local, first, {}, false));
  await refused(await refresh(local, first, { client_id: 'https://another.example/client.json' }));
  await refused(await refresh(local, first, { resource: origin + '/other' }));
  await refused(await refresh(local, first, { scope: 'cards:read activities:write' }));
  const rotated = await issued(await refresh(local, first, { resource }));
  assert.ok(rotated.refresh_token !== first && rotated.access_token !== original.access_token);
  await read(rotated);
  const latest = await issued(await refresh(local, rotated.refresh_token));
  assert.ok(latest.refresh_token !== rotated.refresh_token);
  await read(latest);
  await checkStorage(original, rotated, latest);
  await refused(await refresh(local, first));
  await blocked(local, latest);
  await refused(await refresh(local, latest.refresh_token));

  const revoked = await signIn();
  await refused(await revoke(local, revoked.refresh_token, false));
  await read(revoked);
  assert.equal((await revoke(local, revoked.refresh_token)).status, 200);
  await blocked(local, revoked);
  await refused(await refresh(local, revoked.refresh_token));

  const displaced = await signIn();
  activeOwner = randomUUID();
  await blocked(local, displaced);
  await refused(await refresh(local, displaced.refresh_token));
  activeOwner = uid;
  const inactive = await signIn();
  validFrom = Math.floor(Date.now() / 1000) + 60;
  await blocked(local, inactive);
  await refused(await refresh(local, inactive.refresh_token));
  validFrom = 0;
  const authorizedAt = Date.now();
  const lasting = await signIn();
  const day = 86_400_000;
  t.mock.timers.setTime(authorizedAt + 29 * day);
  const nearExpiry = await issued(await refresh(local, lasting.refresh_token));
  await read(nearExpiry);
  t.mock.timers.setTime(authorizedAt + 30 * day);
  await refused(await refresh(local, nearExpiry.refresh_token));
  assert.ok((await user.collection('entries').get()).empty);
});
