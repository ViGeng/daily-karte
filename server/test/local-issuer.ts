import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  auth, Client, StreamableHTTPClientTransport, UnauthorizedError,
  type FetchLike, type OAuthClientProvider, type OAuthDiscoveryState, type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { generateKeyPair, SignJWT } from 'jose';
import { createJoseVerifier } from '../src/access/index.ts';
import { scopes } from '../src/contracts.ts';

const issuer = 'https://identity.example';
const resource = 'https://journal.example/mcp';
const redirectUrl = 'https://client.example/callback';
const readScope = [scopes.list_cards, scopes.get_summary, scopes.get_period_summary].join(' ');

// Each run owns an ephemeral signer. Only the MCP resource receives real HTTP requests.
export async function createLocalIssuer() {
  const clientId = 'pilot-' + randomUUID();
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const verifyClaims = createJoseVerifier({ issuer, audience: resource, jwks: async () => publicKey });

  async function connect(port: number, subject: 'first' | 'second') {
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    assert.ok(subject === 'first' || subject === 'second');
    let discovery: OAuthDiscoveryState | undefined;
    let saved: StoredOAuthTokens | undefined;
    let verifier = '';
    let state = randomUUID();
    let grant: { code: string; challenge: string; scope: string } | undefined;
    const provider: OAuthClientProvider = {
      redirectUrl,
      clientMetadata: { redirect_uris: [redirectUrl], token_endpoint_auth_method: 'none' },
      clientInformation: () => ({ client_id: clientId, issuer }),
      state: () => state,
      discoveryState: () => discovery,
      saveDiscoveryState: value => { discovery = value; },
      tokens: () => saved,
      saveTokens: value => { saved = value; },
      codeVerifier: () => verifier,
      saveCodeVerifier: value => { verifier = value; },
      redirectToAuthorization(url) {
        const params = url.searchParams;
        const challenge = params.get('code_challenge');
        const scope = params.get('scope');
        assert.ok(!grant && url.origin + url.pathname === issuer + '/authorize');
        assert.ok(params.get('client_id') === clientId && params.get('redirect_uri') === redirectUrl);
        assert.ok(params.get('response_type') === 'code' && params.get('state') === state);
        assert.ok(params.get('resource') === resource && params.get('code_challenge_method') === 'S256');
        assert.ok(challenge && scope && scope === (saved ? readScope : scopes.list_cards));
        grant = { code: randomUUID(), challenge, scope };
      },
    };

    const localFetch: FetchLike = async (input, init) => {
      const url = new URL(input);
      if (url.href === resource || url.href === 'https://journal.example/.well-known/oauth-protected-resource/mcp') {
        return fetch('http://127.0.0.1:' + port + url.pathname, { ...init, redirect: 'error' });
      }
      if (url.href === issuer + '/.well-known/oauth-authorization-server') {
        return Response.json({
          issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
          response_types_supported: ['code'], grant_types_supported: ['authorization_code'],
          token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        });
      }
      assert.ok(url.href === issuer + '/token' && init?.method === 'POST');
      const form = new URLSearchParams(String(init.body));
      const proof = form.get('code_verifier');
      const active = grant;
      grant = undefined;
      if (!active || form.get('code') !== active.code || form.get('grant_type') !== 'authorization_code'
          || form.get('client_id') !== clientId || form.get('redirect_uri') !== redirectUrl
          || form.get('resource') !== resource || !proof || proof.length < 43
          || createHash('sha256').update(proof).digest('base64url') !== active.challenge) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      const signed = await new SignJWT({ client_id: clientId, scope: active.scope })
        .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt' })
        .setIssuer(issuer).setAudience(resource).setSubject(subject).setJti(randomUUID())
        .setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return Response.json({ access_token: signed, token_type: 'Bearer', scope: active.scope });
    };

    const transport = () => new StreamableHTTPClientTransport(new URL(resource), {
      authProvider: provider, fetch: localFetch,
    });
    const initial = transport();
    const client = new Client({ name: 'local-pilot', version: '1' });
    async function exchange() {
      assert.ok(grant && discovery?.resourceMetadata?.resource === resource);
      const { code, scope } = grant;
      await initial.finishAuth(new URLSearchParams({ code, state, iss: issuer }));
      assert.ok(!grant && saved?.scope === scope);
    }
    try {
      await assert.rejects(client.connect(initial), UnauthorizedError);
      await exchange();
      // The initial challenge only authorizes card lookup. Request fresh consent for both report scopes.
      state = randomUUID();
      await auth(provider, { serverUrl: resource, scope: readScope, forceReauthorization: true, fetchFn: localFetch });
      await exchange();
      await initial.close();
      await client.connect(transport());
      return client;
    } catch (error) {
      await initial.close();
      await client.close();
      throw error;
    }
  }
  return { issuer, resource, clientId, jwksUrl: issuer + '/jwks', verifyClaims, connect };
}
