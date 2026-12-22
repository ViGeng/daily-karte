import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request, type Server } from 'node:http';
import { Client, StreamableHTTPClientTransport, type FetchLike } from '@modelcontextprotocol/client';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { CookieJar } from 'tough-cookie';

export const origin = 'https://sample.example';
export const resource = origin + '/mcp';
export const clientId = 'https://chatgpt.com/oauth/client.json';
export const callback = 'https://chatgpt.com/connector_platform_oauth_redirect';

export async function listen(server: Server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return loopback(address.port);
}

// The socket always targets the test server, including when a browser redirect is unexpected.
function loopback(port: number): FetchLike {
  return async (input, init) => {
    const url = new URL(input, origin);
    assert.ok(url.origin === origin && !url.username && !url.password);
    const body = await new Request(url, init).text();
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, path: url.pathname + url.search, method: init?.method,
        headers: { host: url.host, ...Object.fromEntries(new Headers(init?.headers)) },
        signal: AbortSignal.timeout(15_000),
      }, res => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (typeof value === 'string') headers.set(name, value);
          else if (value) for (const item of value) headers.append(name, item);
        }
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null,
          { status: res.statusCode, headers })));
      });
      req.on('error', reject);
      req.end(body);
    });
  };
}

async function authorize(local: FetchLike, login: string, params: URLSearchParams, consent: string) {
  const jar = new CookieJar();
  let url = new URL('/auth?' + params, origin);
  let prompts = 0;
  for (let step = 0; step < 10; step++) {
    if (url.origin + url.pathname === callback) {
      assert.ok(!url.hash && !url.username && !url.password && !url.searchParams.has('error'));
      assert.ok(url.searchParams.get('iss') === origin && url.searchParams.get('state') === params.get('state'));
      assert.equal(prompts, 2);
      const code = url.searchParams.get('code');
      assert.ok(code);
      return code;
    }
    const browse = async (init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set('cookie', await jar.getCookieString(url.href));
      const response = await local(url, { ...init, headers });
      for (const value of response.headers.getSetCookie()) await jar.setCookie(value, url.href);
      return response;
    };
    const page = await browse();
    if (!url.pathname.startsWith('/interaction/')) {
      assert.ok([302, 303].includes(page.status));
      const next = page.headers.get('location');
      assert.ok(next);
      url = new URL(next, url);
      continue;
    }
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
    assert.ok((await page.text()).includes(prompts++ ? consent : 'Continue with Google'));
    const decision = await browse({
      method: 'POST', headers: { origin, authorization: 'Bearer ' + login, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'allow' }),
    });
    if (decision.status === 401) throw new Error('The caller cannot sign in.');
    assert.equal(decision.status, 200);
    url = new URL((await decision.json()).continueTo, url);
    assert.ok(url.origin === origin && /^\/auth\/[A-Za-z0-9_-]+$/.test(url.pathname) && !url.search && !url.hash);
  }
  assert.fail('The issuer did not return to the registered callback.');
}

export async function createChatGPTClient() {
  const kid = randomUUID();
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const clientJwks = { keys: [{ ...await exportJWK(publicKey), alg: 'RS256', use: 'sig', kid }] };

  async function submit(local: FetchLike, path: string, fields: Record<string, string>, signed: boolean) {
    const form = new URLSearchParams({ client_id: clientId, ...fields });
    if (signed) {
      const client = fields.client_id ?? clientId;
      form.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
      form.set('client_assertion', await new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid })
        .setIssuer(client).setSubject(client).setAudience(origin + path).setJti(randomUUID())
        .setIssuedAt().setExpirationTime('60s').sign(privateKey));
    }
    return local(path, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form,
    });
  }

  function begin(scope: string) {
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({
      client_id: clientId, redirect_uri: callback, resource, state: randomUUID(), response_type: 'code',
      scope, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    async function signIn(local: FetchLike, login: string, consent: string) {
      const code = await authorize(local, login, params, consent);
      return (signed = true) => submit(local, '/token', {
        grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: callback, resource,
      }, signed);
    }
    return { params, signIn };
  }
  function refresh(local: FetchLike, value: string, fields: Record<string, string> = {}, signed = true) {
    return submit(local, '/token', { grant_type: 'refresh_token', refresh_token: value, ...fields }, signed);
  }

  function revoke(local: FetchLike, value: string, signed = true) {
    return submit(local, '/token/revocation', { token: value, token_type_hint: 'refresh_token' }, signed);
  }

  return { clientJwks, begin, refresh, revoke };
}

export async function connect(local: FetchLike, access: string) {
  const client = new Client({ name: 'chatgpt-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
    fetch: local, requestInit: { headers: { authorization: 'Bearer ' + access } },
  }));
  return client;
}
