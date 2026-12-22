import assert from 'node:assert/strict';
import test from 'node:test';
import { createResource } from '../src/access/resource.ts';
import { scopes } from '../src/contracts.ts';
import { decide } from '../src/policy/index.ts';

const config = {
  resource: 'https://journal.example/mcp',
  issuer: 'https://identity.example',
  jwksUrl: 'https://identity.example/jwks',
  now: () => 1_800_000_000_000,
  lookup: async () => 'linked-user',
};

const claims = {
  iss: config.issuer,
  aud: config.resource,
  sub: 'external-user',
  client_id: 'test-client',
  scope: scopes.list_cards,
  iat: config.now() / 1000 - 10,
  exp: config.now() / 1000 + 300,
  jti: 'fixture',
};

test('Discovery identifies the exact MCP resource and its trusted issuer.', () => {
  const { metadata, metadataPath, challenge } = createResource(config);
  assert.deepEqual(metadata, {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: Object.values(scopes),
  });
  assert.equal(metadataPath, '/.well-known/oauth-protected-resource/mcp');
  assert.equal(challenge,
    `Bearer resource_metadata="https://journal.example${metadataPath}", scope="cards:read"`);
  assert.equal(createResource({ ...config, resource: 'https://journal.example' }).metadataPath,
    '/.well-known/oauth-protected-resource');
  assert.match(createResource(config).insufficientScope('merge_activity'), /scope="activities:write activities:merge"/);
});

test('Unsafe or ambiguous configuration fails before the service starts.', () => {
  for (const field of ['resource', 'issuer', 'jwksUrl']) {
    for (const value of ['http://example.org', 'https://name@example.org',
      'https://example.org/?q=x', 'https://example.org/#x', 'https://example.org/a/../b']) {
      assert.throws(() => createResource({ ...config, [field]: value }));
    }
  }
});

test('The default verifier rejects malformed input without contacting a provider.', async () => {
  const { identity } = createResource(config);
  await assert.rejects(identity.verify('Bearer fixture'), { code: 'UNAUTHENTICATED' });
});

test('Trusted claims still need a valid issuer, exact audience, lifetime and grant.', async () => {
  for (const [changes, code] of [
    [{ iss: 'https://another.example' }, 'UNAUTHENTICATED'],
    [{ aud: 'https://journal.example/other' }, 'UNAUTHENTICATED'],
    [{ exp: config.now() / 1000 }, 'UNAUTHENTICATED'],
    [{ scope: 'unrelated:read' }, 'DENIED'],
  ] as const) {
    const { identity } = createResource({ ...config, verifyClaims: async () => ({ ...claims, ...changes }) });
    await assert.rejects(identity.verify('Bearer fixture'), { code });
  }
});

test('Each request checks the account link so unlinking immediately revokes access.', async () => {
  let linked: string | undefined = 'linked-user';
  const { identity } = createResource({
    ...config,
    verifyClaims: async () => ({ ...claims, uid: 'untrusted' }),
    lookup: async (issuer, subject) => {
      assert.equal(issuer, claims.iss);
      assert.equal(subject, claims.sub);
      return linked;
    },
  });
  assert.deepEqual(await identity.verify('Bearer fixture'), {
    uid: linked, clientId: claims.client_id, scopes: [scopes.list_cards],
  });
  linked = undefined;
  await assert.rejects(identity.verify('Bearer fixture'), { code: 'UNAUTHENTICATED' });
});

test('Only the trusted account policy can require an extra review or block an authorized action.', async () => {
  const policy = { list_cards: 'ask' as 'ask' | 'deny' };
  let unavailable = false;
  const resource = createResource({
    ...config,
    verifyClaims: async () => ({ ...claims, policy: { list_cards: 'allow' } }),
    async readPolicy(uid, client) {
      assert.equal(uid, 'linked-user');
      assert.equal(client, claims.client_id);
      if (unavailable) throw new Error('test failure');
      return policy;
    },
  });
  const first = await resource.identity.verify('Bearer fixture');
  policy.list_cards = 'deny';
  assert.equal(decide(first, 'list_cards'), 'ask');
  assert.equal(decide(await resource.identity.verify('Bearer fixture'), 'list_cards'), 'deny');
  unavailable = true;
  await assert.rejects(resource.identity.verify('Bearer fixture'), { code: 'UNAVAILABLE' });
});
