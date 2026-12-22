import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import {
  Client, IssuerMismatchError, StreamableHTTPClientTransport, UnauthorizedError,
  type FetchLike, type OAuthClientProvider, type OAuthDiscoveryState, type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { createResource } from '../src/access/resource.ts';
import { createHttpServer } from '../src/http.ts';
import { MemoryJournal } from '../src/store/index.ts';

test('The SDK discovers the MCP resource and completes a local read-only PKCE grant.', async t => {
  const audience = 'https://journal.example/mcp';
  const issuer = 'https://identity.example';
  const clientId = 'local-client';
  const redirectUrl = 'https://client.example/callback';
  const state = randomUUID();
  let issued = false;
  const resource = createResource({
    resource: audience, issuer, jwksUrl: issuer + '/jwks',
    lookup: async (iss, sub) => iss === issuer && sub === 'owner' ? 'local-user' : undefined,
    verifyClaims: async raw => {
      if (!issued || raw !== 'fixture') throw new Error('The local grant is missing.');
      return {
        iss: issuer, aud: audience, sub: 'owner', client_id: clientId,
        scope: 'cards:read', exp: Math.floor(Date.now() / 1000) + 60,
      };
    },
  });
  const card = { id: 'card-book', name: 'Reading', duration: 30 };
  const journal = new MemoryJournal({
    'local-user': { cards: [{ ...card, color: 'sage', icon: 'book' }], entries: [] },
  });
  const server = createHttpServer({ resource, journal });
  const client = new Client({ name: clientId, version: '1.0.0' });
  t.after(async () => {
    try {
      await client.close();
    } finally {
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    }
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  let redirect: URL | undefined;
  let discovery: OAuthDiscoveryState | undefined;
  let saved: StoredOAuthTokens | undefined;
  let verifier = '';
  let discovered = false;
  const authProvider: OAuthClientProvider = {
    redirectUrl,
    clientMetadata: { redirect_uris: [redirectUrl], token_endpoint_auth_method: 'none' },
    clientInformation: () => ({ client_id: clientId, issuer }),
    state: () => state,
    tokens: () => saved,
    saveTokens: value => { saved = value; },
    discoveryState: () => discovery,
    saveDiscoveryState: value => { discovery = value; },
    redirectToAuthorization: url => { redirect = url; },
    codeVerifier: () => verifier,
    saveCodeVerifier: value => { verifier = value; },
  };

  // Only the real resource handler receives network traffic, always on loopback.
  const localFetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.origin === new URL(audience).origin) {
      assert.ok(url.pathname === '/mcp' || url.pathname === resource.metadataPath);
      if (url.pathname === resource.metadataPath) discovered = true;
      return fetch(`http://127.0.0.1:${address.port}${url.pathname}`, { ...init, redirect: 'error' });
    }
    if (url.href === issuer + '/.well-known/oauth-authorization-server') {
      return Response.json({
        issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        response_types_supported: ['code'], grant_types_supported: ['authorization_code'],
        token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    assert.equal(url.href, issuer + '/token');
    assert.equal(init?.method, 'POST');
    assert.equal(issued, false);
    const form = new URLSearchParams(String(init.body));
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('client_id'), clientId);
    assert.equal(form.get('redirect_uri'), redirectUrl);
    assert.equal(form.get('resource'), audience);
    assert.equal(form.get('code'), 'simulated-consent');
    const pkce = form.get('code_verifier');
    assert.ok(pkce && pkce.length >= 43);
    assert.ok(createHash('sha256').update(pkce).digest('base64url') === redirect?.searchParams.get('code_challenge'));
    issued = true;
    return Response.json({ access_token: 'fixture', token_type: 'Bearer', scope: 'cards:read' });
  };
  const connect = () => new StreamableHTTPClientTransport(new URL(audience), { authProvider, fetch: localFetch });
  const transport = connect();
  await assert.rejects(client.connect(transport), UnauthorizedError);
  assert.ok(discovered);
  assert.ok(redirect);
  assert.equal(redirect.origin + redirect.pathname, issuer + '/authorize');
  const params = redirect.searchParams;
  assert.equal(params.get('client_id'), clientId);
  assert.equal(params.get('redirect_uri'), redirectUrl);
  assert.equal(params.get('response_type'), 'code');
  assert.equal(params.get('scope'), 'cards:read');
  assert.equal(params.get('resource'), audience);
  assert.equal(params.get('code_challenge_method'), 'S256');
  const callback = new URLSearchParams({
    code: 'simulated-consent', state: params.get('state') ?? '', iss: issuer,
  });
  assert.ok(callback.get('state') === state);
  await assert.rejects(transport.finishAuth(new URLSearchParams({ iss: 'https://other.example' })), IssuerMismatchError);
  assert.equal(issued, false);
  await transport.finishAuth(callback);
  assert.ok(issued);
  await client.connect(connect());
  const discoveryTools = await client.listTools();
  const reportTool = discoveryTools.tools.find(tool => tool.name === 'get_period_summary');
  assert.deepEqual(reportTool?._meta?.securitySchemes, [{ type: 'oauth2', scopes: ['reports:read'] }]);
  const list = await client.callTool({ name: 'list_cards', arguments: {} });
  assert.deepEqual(list.structuredContent, { cards: [card] });
  for (const request of [
    { name: 'get_period_summary', arguments: { period: 'week', date: '2026-01-15' } },
    { name: 'record_activity', arguments: { operationId: 'local-capture', cardId: card.id } },
  ]) {
    const denied = await client.callTool(request);
    assert.equal(denied.isError, true);
    assert.match(JSON.stringify(denied.content), /DENIED/);
    const required = request.name === 'get_period_summary' ? 'reports:read' : 'activities:write';
    const challenge = denied._meta?.['mcp/www_authenticate'];
    assert.ok(Array.isArray(challenge) && challenge.length === 1);
    assert.ok(challenge[0].includes('scope="' + required + '"'));
    assert.match(challenge[0], /error="insufficient_scope", error_description="[^"]+"/);
    assert.ok(challenge[0].includes('resource_metadata="https://journal.example' + resource.metadataPath + '"'));
  }
});
