import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  auth, Client, StreamableHTTPClientTransport, UnauthorizedError,
  type FetchLike, type OAuthClientProvider, type OAuthDiscoveryState, type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { CookieJar } from 'tough-cookie';
import { scopes } from '../src/contracts.ts';
import type { startIdentityPilot } from '../src/identity.ts';

type Pilot = Awaited<ReturnType<typeof startIdentityPilot>>;
const readScope = [scopes.list_cards, scopes.get_summary, scopes.get_period_summary].join(' ');

// The jar uses the logical HTTPS origin. Every network request goes to a fixed loopback listener.
function browser(pilot: Pilot, idToken: string) {
  const { issuer, issuerPort, clientId, redirectUrl } = pilot;
  const jar = new CookieJar();
  return async (start: URL, decision: 'allow' | 'deny') => {
    let url = start;
    for (let step = 0; step < 10; step++) {
      if (url.origin + url.pathname === redirectUrl) {
        assert.ok(!url.hash && !url.username && !url.password);
        assert.ok(url.searchParams.get('iss') === issuer);
        assert.ok(url.searchParams.get('state') === start.searchParams.get('state'));
        return url.searchParams;
      }
      assert.ok(url.origin === issuer && !url.username && !url.password);
      const local = 'http://127.0.0.1:' + issuerPort + url.pathname + url.search;
      const request = async (init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set('cookie', await jar.getCookieString(url.href));
        const response = await fetch(local, { ...init, headers, redirect: 'manual' });
        for (const header of response.headers.getSetCookie()) await jar.setCookie(header, url.href);
        return response;
      };
      let response = await request();
      if (url.pathname.startsWith('/interaction/')) {
        assert.equal(response.status, 200);
        const details = await response.json();
        assert.ok(details.clientId === clientId && ['login', 'consent'].includes(details.prompt));
        assert.deepEqual(new Set(details.scopes), new Set(start.searchParams.get('scope')?.split(' ')));
        const post = (origin: string, value?: string) => request({
          method: 'POST', body: JSON.stringify({ decision }),
          headers: { origin, 'content-type': 'application/json', ...(value && { authorization: 'Bearer ' + value }) },
        });
        assert.equal((await post('https://other.invalid', idToken)).status, 403);
        assert.equal((await post(issuer)).status, 401);
        response = await post(issuer, idToken);
      }
      assert.ok([302, 303].includes(response.status), 'The issuer must redirect after the interaction.');
      const location = response.headers.get('location');
      assert.ok(location);
      url = new URL(location, url);
    }
    assert.fail('The browser did not reach the registered callback.');
  };
}

export async function connectIdentity(pilot: Pilot, idToken: string, decision: 'allow' | 'deny') {
  const { issuer, resource, clientId, redirectUrl, mcpPort, issuerPort, ownerPort } = pilot;
  const browse = browser(pilot, idToken);
  let state = randomUUID();
  let verifier = '';
  let discovery: OAuthDiscoveryState | undefined;
  let saved: StoredOAuthTokens | undefined;
  let authorization: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl, clientMetadata: { redirect_uris: [redirectUrl], token_endpoint_auth_method: 'none' },
    clientInformation: () => ({ client_id: clientId, issuer }),
    discoveryState: () => discovery,
    saveDiscoveryState: value => { discovery = value; },
    state: () => state,
    tokens: () => saved,
    saveTokens: value => { saved = value; },
    codeVerifier: () => verifier,
    saveCodeVerifier: value => { verifier = value; },
    redirectToAuthorization(url) {
      const params = url.searchParams;
      assert.ok(url.origin + url.pathname === issuer + '/auth');
      assert.ok(params.get('client_id') === clientId && params.get('redirect_uri') === redirectUrl);
      assert.ok(params.get('state') === state && params.get('response_type') === 'code');
      assert.ok(params.get('resource') === resource && params.get('code_challenge_method') === 'S256');
      assert.ok(params.get('scope') === (saved ? readScope : scopes.list_cards));
      authorization = url;
    },
  };
  const localFetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const mcp = url.href === resource || url.href === new URL('/.well-known/oauth-protected-resource/mcp', resource).href;
    if (!mcp) {
      assert.ok(url.href === issuer + '/.well-known/oauth-authorization-server' || url.href === issuer + '/token');
      if (url.pathname === '/token') {
        const form = new URLSearchParams(String(init?.body));
        assert.ok(form.get('resource') === resource && form.get('redirect_uri') === redirectUrl);
        assert.ok(form.get('code_verifier') === verifier && verifier.length >= 43);
        assert.ok(createHash('sha256').update(verifier).digest('base64url') === authorization?.searchParams.get('code_challenge'));
      }
    }
    return fetch('http://127.0.0.1:' + (mcp ? mcpPort : issuerPort) + url.pathname, { ...init, redirect: 'error' });
  };
  const transport = () => new StreamableHTTPClientTransport(new URL(resource), {
    authProvider: provider, fetch: localFetch,
  });
  const initial = transport();
  const client = new Client({ name: 'identity-test', version: '1' });
  async function exchange() {
    assert.ok(authorization && discovery?.resourceMetadata?.resource === resource);
    const params = await browse(authorization, decision);
    if (decision === 'deny') {
      assert.ok(params.get('error') === 'access_denied' && !params.has('code') && !saved);
      return;
    }
    assert.ok(params.has('code') && !params.has('error'));
    await initial.finishAuth(params);
    assert.ok(saved && !saved.refresh_token && saved.issuer === issuer);
    assert.deepEqual(new Set(saved.scope?.split(' ')), new Set(authorization.searchParams.get('scope')?.split(' ')));
    authorization = undefined;
  }
  try {
    await assert.rejects(client.connect(initial), UnauthorizedError);
    await exchange();
    if (decision === 'deny') {
      await initial.close();
      return;
    }
    state = randomUUID();
    await auth(provider, { serverUrl: resource, scope: readScope, forceReauthorization: true, fetchFn: localFetch });
    await exchange();
    assert.ok(saved);
    const owner = await fetch('http://127.0.0.1:' + ownerPort + '/review/pending', {
      headers: { authorization: 'Bearer ' + saved.access_token }, redirect: 'error',
    });
    assert.equal(owner.status, 401);
    await initial.close();
    await client.connect(transport());
    return client;
  } catch (error) {
    await client.close();
    await initial.close();
    throw error;
  }
}
