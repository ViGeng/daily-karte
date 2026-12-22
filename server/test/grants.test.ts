import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { Timestamp, type Firestore } from '@google-cloud/firestore';
import { errors } from 'oidc-provider';
import { grantAdapter, maximumLifetime } from '../src/access/grants.ts';
import { createAuthorization } from '../src/access/authorization.ts';

const issuer = 'https://owner.example';
const resource = issuer + '/mcp';
const clientId = 'https://client.example';
const subject = randomBytes(32).toString('hex');
const identifier = () => randomBytes(32).toString('base64url');
const iat = 1_800_000_000;
const owner = { accountId: subject, clientId, iat, exp: iat + maximumLifetime };
const grant = { ...owner, kind: 'Grant', resources: { [resource]: 'cards:read' } };

// This double only permits immutable creates and reads of exact documents.
function fixture() {
  const documents = new Map<string, { body?: unknown; expiresAt: Timestamp }>();
  const db = {
    collection(name: string) {
      assert.equal(name, 'mcpOAuth');
      return { doc(id: string) {
        return {
          id,
          async create(data: { expiresAt: Timestamp }) {
            if (documents.has(id)) throw Object.assign(new Error('Already exists.'), { code: 6 });
            documents.set(id, data);
          },
        };
      } };
    },
    async getAll(...refs: { id: string }[]) {
      return refs.map(({ id }) => ({ exists: documents.has(id), get: () => documents.get(id)?.body }));
    },
  } as unknown as Firestore;
  const calls: number[] = [];
  let clock = iat;
  const renewal = { db, async active(account: string, issuedAt: number) {
    calls.push(issuedAt);
    return account === subject;
  } };
  const host = (origin = issuer) => grantAdapter(origin, renewal, () => clock);
  return { host, documents, renewal, calls, setTime(value: number) { clock = value; } };
}

test('A durable grant expires at thirty days from sign-in even across process restarts.', async () => {
  const { host, setTime, calls, documents, renewal } = fixture();
  const id = identifier();
  assert.equal(maximumLifetime, 30 * 24 * 60 * 60);
  await host()('Grant').upsert(id, grant);
  await assert.rejects(host()('Grant').upsert(id, grant), errors.InvalidGrant);
  assert.equal(await host('https://other.example')('Grant').find(id), undefined);
  await assert.rejects(host()('Grant').upsert(identifier(), { ...grant, exp: grant.exp + 1 }), errors.InvalidGrant);
  setTime(grant.exp - 1);
  assert.ok(await host()('Grant').find(id));
  assert.deepEqual(calls, [iat]);
  renewal.active = async () => { setTime(grant.exp); return true; };
  assert.equal(await host()('Grant').find(id), undefined);
  assert.equal(await host()('Grant').find(id), undefined);
  assert.equal(documents.size, 1);
  for (const row of documents.values()) assert.equal(row.expiresAt.toMillis(), grant.exp * 1000);
});

test('Two instances cannot both rotate one refresh grant and the race revokes its whole family.', async () => {
  const { host, documents } = fixture();
  const first = host();
  const second = host();
  const grantId = identifier();
  const refresh = identifier();
  const access = identifier();
  const common = { ...owner, grantId, gty: 'authorization_code', scope: 'cards:read' };
  await first('Grant').upsert(grantId, grant);
  await first('RefreshToken').upsert(refresh, {
    ...common, kind: 'RefreshToken', jti: refresh, resource, iiat: iat, authTime: iat, rotations: 0,
    sid: refresh, sessionUid: access,
  });
  await first('AccessToken').upsert(access, {
    ...common, kind: 'AccessToken', jti: access, aud: resource, exp: iat + 300, extra: { unrelated: refresh },
  });
  assert.ok((await second('AccessToken').find(access))?.jti === access);
  assert.equal(await second('RefreshToken').find(access), undefined);
  const claims = await Promise.allSettled([first('RefreshToken').consume(refresh), second('RefreshToken').consume(refresh)]);
  assert.equal(claims.filter(item => item.status === 'fulfilled').length, 1);
  assert.ok(claims.some(item => item.status === 'rejected' && item.reason instanceof errors.InvalidGrant));
  assert.equal(await first('Grant').find(grantId), undefined);
  assert.equal(await second('Grant').find(grantId), undefined);
  assert.equal((await second('RefreshToken').find(refresh))?.consumed, true);
  const stored = JSON.stringify([...documents]);
  assert.ok(!stored.includes(refresh) && !stored.includes(access));
  assert.equal(documents.size, 5);
});

test('Replayed signed client assertions fail after restart and incomplete interactions remain local.', async () => {
  const { host, documents, renewal } = fixture();
  const first = host();
  const id = identifier();
  const session = first('Interaction');
  await session.upsert(id, { kind: 'Interaction', ...owner });
  assert.ok(await session.find(id));
  assert.equal(await host()('Interaction').find(id), undefined);
  assert.equal(documents.size, 0);
  const replay = { kind: 'ReplayDetection', iat, exp: iat + 60 };
  await first('ReplayDetection').upsert(id, replay);
  assert.ok(await host()('ReplayDetection').find(id));
  await assert.rejects(host()('ReplayDetection').upsert(id, replay), errors.InvalidClientAuth);
  await assert.rejects(createAuthorization({
    issuer, resource, clientId, renewal, redirectUrl: clientId + '/callback', scopes: ['cards:read'],
    verifyLogin: async () => ({ uid: 'example' }), link: async () => {},
  }), /requires a signed client/);
});
