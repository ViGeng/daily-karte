import assert from 'node:assert/strict';
import test from 'node:test';

import { createIdentity, createJoseVerifier, requireScope, resourceMetadata } from '../src/access/index.ts';
import { scopes, ServiceError } from '../src/contracts.ts';
import type { Action, Failure } from '../src/contracts.ts';

const issuer = 'https://issuer.example/tenant';
const audience = 'https://journal.example/mcp';
const now = () => 1_800_000_000_000;
const seconds = now() / 1000;
const claims = {
  iss: issuer, aud: audience, exp: seconds + 60,
  sub: 'member-a', client_id: 'client-a', scope: 'cards:read',
};

function failsWith(code: Failure) {
  return (error: unknown) => error instanceof ServiceError && error.code === code && error.message === code;
}

function fixture(overrides: Record<string, unknown> = {}) {
  const links = new Map([['member-a', 'account-a'], ['member-b', 'account-b']]);
  const lookups: string[][] = [];
  const verified: string[] = [];
  const identity = createIdentity({
    issuer, audience, now,
    async verifyClaims(raw) {
      verified.push(raw);
      if (raw === 'sample-b') return { ...claims, sub: 'member-b', client_id: 'client-b' };
      if (raw !== 'sample-a') throw new Error('The synthetic verifier rejected the sample.');
      return { ...claims, ...overrides };
    },
    async lookup(iss, subject) {
      lookups.push([iss, subject]);
      return links.get(subject);
    },
  });
  return { identity, links, lookups, verified };
}

test('Only a single Bearer value reaches the verifier.', async () => {
  const { identity, verified, lookups } = fixture();
  for (const header of [
    undefined, '', 'Basic sample-a', 'Bearer', 'Bearer ', 'Bearer\tsample-a',
    'Bearer sample-a sample-b', 'Bearer sample-a, Bearer sample-b', 'Bearer sample-a\n',
  ]) {
    await assert.rejects(identity.verify(header), failsWith('UNAUTHENTICATED'));
  }
  assert.deepEqual(verified, []);
  await assert.rejects(identity.verify('Bearer invalid'), failsWith('UNAUTHENTICATED'));
  assert.deepEqual(lookups, []);
  await identity.verify('bearer  sample-a');
  assert.deepEqual(verified, ['invalid', 'sample-a']);
});

test('Invalid claims fail before the account lookup.', async () => {
  const invalid = [
    { iss: issuer + '/' }, { iss: undefined }, { aud: audience + '/other' }, { aud: undefined },
    { aud: [audience, 12] }, { aud: [] }, { exp: undefined }, { exp: seconds },
    { exp: seconds - 1 }, { exp: String(seconds + 1) }, { exp: NaN }, { exp: Infinity },
    { nbf: seconds + 1 }, { nbf: 'now' }, { iat: seconds + 1 }, { iat: NaN },
    { sub: ' ' }, { sub: 'member-a\n' }, { sub: 1 }, { sub: undefined, email: 'member-a' },
    { client_id: '' }, { client_id: 1 }, { client_id: ' client-a' }, { client_id: undefined, azp: 'client-a' },
    { scope: undefined }, { scope: '' }, { scope: ['cards:read'] }, { scope: 'cards:read\tsummary:read' },
    { scope: 'cards:read  summary:read' }, { scope: 'cards:read "' }, { scope: 'cards:read \\' },
  ];
  for (const values of invalid) {
    const { identity, lookups } = fixture(values);
    await assert.rejects(identity.verify('Bearer sample-a'), failsWith('UNAUTHENTICATED'), Object.keys(values).join(', '));
    assert.deepEqual(lookups, []);
  }
});

test('Every request uses the current issuer and subject link, even when claims suggest another owner.', async () => {
  const { identity, links, lookups } = fixture({
    aud: ['https://other.example', audience], nbf: seconds, iat: seconds,
    uid: 'account-b', owner: 'account-b', email: 'member-b', clientId: 'client-b',
    policy: { get_period_summary: 'allow' }, approved: true, scopes: ['reports:read'],
  });
  const a = { uid: 'account-a', clientId: 'client-a', scopes: ['cards:read'] };
  const b = { uid: 'account-b', clientId: 'client-b', scopes: ['cards:read'] };
  links.delete('member-a');
  await assert.rejects(identity.verify('Bearer sample-a'), failsWith('UNAUTHENTICATED'));
  links.set('member-a', 'account-a');
  assert.deepEqual(await identity.verify('Bearer sample-a'), a);
  assert.deepEqual(await identity.verify('Bearer sample-b'), b);
  links.delete('member-a');
  await assert.rejects(identity.verify('Bearer sample-a'), failsWith('UNAUTHENTICATED'));
  assert.deepEqual(await identity.verify('Bearer sample-b'), b);
  assert.deepEqual(lookups, [
    [issuer, 'member-a'], [issuer, 'member-a'], [issuer, 'member-b'],
    [issuer, 'member-a'], [issuer, 'member-b'],
  ]);
});

test('An empty binding cannot identify an account.', async () => {
  const { identity, links } = fixture();
  for (const invalid of ['', ' ', 'account-a\n']) {
    links.set('member-a', invalid);
    await assert.rejects(identity.verify('Bearer sample-a'), failsWith('UNAUTHENTICATED'));
  }
});

test('A lookup failure cannot fall back to a claimed account or leak internal details.', async () => {
  const identity = createIdentity({
    issuer, audience, now,
    verifyClaims: async () => ({ ...claims, uid: 'account-a' }),
    lookup: async () => { throw new Error('The synthetic link store failed.'); },
  });
  await assert.rejects(identity.verify('Bearer sample-a'), failsWith('UNAVAILABLE'));
});

test('Only exact operation grants pass, including the independent merge grant.', async () => {
  const actions = Object.keys(scopes) as Action[];
  for (const granted of actions) {
    const scope = scopes[granted];
    const { identity } = fixture({ scope: 'openid ' + scope + ' ' + scope });
    const caller = await identity.verify('Bearer sample-a');
    assert.deepEqual(caller.scopes, [scope]);
    for (const requested of actions) {
      if (granted === requested) requireScope(caller, requested);
      else assert.throws(() => requireScope(caller, requested), failsWith('DENIED'));
    }
  }
  const { identity } = fixture({ scope: 'CARDS:READ cards:read:all *' });
  await assert.rejects(identity.verify('Bearer sample-a'), failsWith('DENIED'));
});

test('Daily summaries and retired detail grants cannot authorize a period report.', async () => {
  const { identity } = fixture({ scope: 'cards:read summary:read activities:read', approved: true });
  const caller = await identity.verify('Bearer sample-a');
  requireScope(caller, 'list_cards');
  requireScope(caller, 'get_summary');
  assert.throws(() => requireScope(caller, 'get_period_summary'), failsWith('DENIED'));
});

test('Discovery publishes only the HTTPS resource, issuer and supported grants.', () => {
  assert.deepEqual(resourceMetadata(audience, issuer), {
    resource: audience, authorization_servers: [issuer], scopes_supported: Object.values(scopes),
  });
  for (const invalid of [
    'http://example.test', 'https://user@example.test', 'https://example.test?q',
    'https://example.test#fragment', 'https://example.test/\0', 'https:/example.test', 'example.test',
  ]) {
    assert.throws(() => resourceMetadata(invalid, issuer), TypeError);
    assert.throws(() => resourceMetadata(audience, invalid), TypeError);
    assert.throws(() => createJoseVerifier({ issuer: invalid, audience, jwks: { keys: [] } }), TypeError);
    assert.throws(() => createJoseVerifier({ issuer, audience: invalid, jwks: { keys: [] } }), TypeError);
  }
});

test('The offline jose verifier rejects malformed input and cannot trust an unknown signer.', async () => {
  const verifyClaims = createJoseVerifier({ issuer, audience, now, jwks: { keys: [] } });
  await assert.rejects(verifyClaims('synthetic'), { code: 'ERR_JWS_INVALID' });
  const sample = (alg: string) => Buffer.from(JSON.stringify({ alg, typ: 'at+jwt' })).toString('base64url') + '.e30.AA';
  await assert.rejects(verifyClaims(sample('HS256')), { code: 'ERR_JOSE_ALG_NOT_ALLOWED' });
  await assert.rejects(verifyClaims(sample('RS256')), { code: 'ERR_JWKS_NO_MATCHING_KEY' });
});
