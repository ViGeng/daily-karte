import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { test, type TestContext } from 'node:test';
import { Client, StreamableHTTPClientTransport, type FetchLike } from '@modelcontextprotocol/client';
import { createStagingServer } from '../src/staging.ts';

const common = {
  TZ: 'Europe/Berlin', K_SERVICE: 'daily-karte-mcp-staging', PORT: '8080',
  MCP_ORIGIN: 'https://daily-karte-mcp-staging-123456789012.europe-west3.run.app',
};
const iam = {
  ...common, MCP_MODE: 'private-iam-fixture', K_CONFIGURATION: common.K_SERVICE,
  K_REVISION: common.K_SERVICE + '-00001-sample',
};
const env = {
  ...common, MCP_MODE: 'isolated-staging',
  MCP_ISSUER: 'https://issuer.example', MCP_JWKS_URL: 'https://issuer.example/jwks',
  MCP_CLIENT_ID: 'test-client', MCP_SUBJECT_A: 'first', MCP_SUBJECT_B: 'second',
};
const host = new URL(env.MCP_ORIGIN).host;
const proxyHost = 'daily-karte-mcp-staging-abcdefghij-ey.a.run.app';
const resource = env.MCP_ORIGIN + '/mcp';
const metadata = env.MCP_ORIGIN + '/.well-known/oauth-protected-resource/mcp';

async function fixture(t: TestContext, mode: 'oauth' | 'iam' | 'proxy' = 'oauth') {
  const verify = t.mock.fn(async (subject: string) => ({
    iss: env.MCP_ISSUER, aud: resource, exp: Math.floor(Date.now() / 1000) + 60,
    sub: ['wrong-client', 'daily-only'].includes(subject) ? env.MCP_SUBJECT_A : subject,
    client_id: subject === 'wrong-client' ? 'unknown' : env.MCP_CLIENT_ID,
    scope: subject === 'daily-only' ? 'cards:read summary:read'
      : 'cards:read summary:read reports:read activities:read activities:write activities:merge',
  }));
  const server = mode === 'oauth' ? createStagingServer(env, verify)
    : createStagingServer(mode === 'proxy' ? { ...iam, MCP_IAM_PROXY_HOST: proxyHost } : iam);
  const clients: Client[] = [];
  t.after(async () => {
    try {
      await Promise.all(clients.map(client => client.close()));
    } finally {
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    }
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  // The SDK sees the canonical HTTPS origin, but the socket always targets the test listener.
  const local: FetchLike = async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, env.MCP_ORIGIN);
    const body = await new Request(url, init).text();
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: address.port, path: url.pathname, method: init?.method,
        headers: { host, ...Object.fromEntries(new Headers(init?.headers)) },
        signal: AbortSignal.timeout(3000),
      }, res => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (typeof value === 'string') headers.set(name, value);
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
  async function connect(subject?: string) {
    const client = new Client({ name: env.MCP_CLIENT_ID, version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
      fetch: local, requestInit: subject ? { headers: { Authorization: 'Bearer ' + subject } } : undefined,
    }));
    return client;
  }
  return { local, connect, verify, port: address.port };
}

test('Both staging modes reject invalid service settings before opening a listener.', () => {
  for (const settings of [env, iam]) {
    for (const override of [
      { MCP_MODE: 'production' }, { K_SERVICE: 'daily-karte' }, { TZ: 'UTC' },
      { PORT: '0' }, { PORT: '65536' }, { PORT: '8080x' },
      { MCP_ORIGIN: 'http://' + host }, { MCP_ORIGIN: env.MCP_ORIGIN + '/mcp' },
      { MCP_ORIGIN: env.MCP_ORIGIN + '.example' }, { MCP_ORIGIN: 'https://different-123.europe-west3.run.app' },
    ]) assert.throws(() => createStagingServer({ ...settings, ...override }));
  }
  for (const override of [
    { MCP_SUBJECT_A: '' }, { MCP_SUBJECT_B: env.MCP_SUBJECT_A }, { MCP_CLIENT_ID: 'two clients' },
    { MCP_ISSUER: 'http://issuer.example' }, { MCP_JWKS_URL: 'http://issuer.example/jwks' },
  ]) assert.throws(() => createStagingServer({ ...env, ...override }));
  for (const override of [
    { K_REVISION: undefined }, { K_REVISION: 'other-00001-x' },
    { K_CONFIGURATION: undefined }, { K_CONFIGURATION: 'daily-karte' },
  ]) assert.throws(() => createStagingServer({ ...iam, ...override }));
  assert.throws(() => createStagingServer(iam, async () => ({})));
  assert.throws(() => createStagingServer({ ...env, MCP_IAM_PROXY_HOST: proxyHost }));
  for (const invalid of [
    '', host, 'https://' + proxyHost, proxyHost + ':443', proxyHost + '/mcp', proxyHost + '.example',
    proxyHost.replace(common.K_SERVICE, 'different-service'), '*.a.run.app',
  ]) assert.throws(() => createStagingServer({ ...iam, MCP_IAM_PROXY_HOST: invalid }));
});

test('Only the configured IAM proxy host is accepted and the trusted origin stays canonical.', async t => {
  const health = common.MCP_ORIGIN + '/health';
  const direct = await fixture(t, 'iam');
  assert.equal((await direct.local(health, { headers: { host: proxyHost } })).status, 403);
  const { local, port } = await fixture(t, 'proxy');
  const status = async (headers: Record<string, string>) => (await local(health, { headers })).status;
  assert.equal(await status({ host }), 204);
  assert.equal(await status({ host: proxyHost }), 204);
  assert.equal(await status({ host: proxyHost, origin: common.MCP_ORIGIN }), 204);
  assert.equal(await status({ host: proxyHost, origin: 'https://' + proxyHost }), 403);
  assert.equal(await status({ host: proxyHost.replace('abcdefghij', 'abcdefghik') }), 403);
  assert.equal(await status({ host: 'wrong.example', 'x-forwarded-host': proxyHost, forwarded: 'host=' + proxyHost }), 403);
  const missing = await new Promise<number | undefined>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: '/health', setHost: false,
      signal: AbortSignal.timeout(3000) }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.ok(missing === 400 || missing === 403);
});

async function assertReadOnly(client: Client, cardId: string) {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_period_summary', 'get_summary', 'list_cards']);
  assert.ok(tools.every(tool => tool.annotations?.readOnlyHint));
  for (const call of [
    { name: 'record_activity', arguments: { operationId: 'staging-write', cardId, durationMinutes: 2 } },
    { name: 'get_activities', arguments: { date: '2026-12-21' } },
  ]) await assert.rejects(client.callTool(call), /not found/);
  return tools;
}

test('The IAM fixture presents the same synthetic journal regardless of client-supplied identity.', async t => {
  const { connect, local, verify } = await fixture(t, 'iam');
  assert.equal((await local(metadata)).status, 404);
  const first = await connect();
  const tools = await assertReadOnly(first, 'sample-reading');
  assert.ok(tools.every(tool => !tool._meta?.securitySchemes));
  for (const client of [first, await connect(env.MCP_SUBJECT_B)]) {
    const cards = await client.callTool({ name: 'list_cards', arguments: {} });
    assert.deepEqual(cards.structuredContent, {
      cards: [{ id: 'sample-reading', name: 'Sample reading', duration: 25 }],
    });
    const query = { date: '2026-12-21' };
    const daily = await client.callTool({ name: 'get_summary', arguments: query });
    assert.deepEqual(daily.structuredContent, { count: 1, totalMinutes: 25 });
    const result = await client.callTool({ name: 'get_period_summary', arguments: { ...query, period: 'week' } });
    const data = result.structuredContent;
    assert.ok(!result.isError && data && typeof data === 'object' && 'totalMinutes' in data);
    assert.equal(data.totalMinutes, 25);
    assert.doesNotMatch(JSON.stringify(result), /entryId|cardId|note/);
  }
  assert.equal(verify.mock.callCount(), 0);
});

test('Staging rejects spoofed origins before identity lookup and advertises only read access.', async t => {
  const { local, verify } = await fixture(t);
  const health = env.MCP_ORIGIN + '/health';
  assert.equal((await local(health)).status, 204);
  const post = (headers: Record<string, string>) => local(resource, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}',
  });
  const spoofed: Record<string, string>[] = [
    { host: 'wrong.example' }, { origin: 'https://wrong.example' },
    { host: 'wrong.example', 'x-forwarded-host': host, 'x-forwarded-proto': 'https',
      forwarded: 'host=' + host + ';proto=https' },
  ];
  for (const spoof of spoofed) {
    assert.equal((await post({ authorization: 'Bearer first', ...spoof })).status, 403);
  }
  const missing = await post({ origin: env.MCP_ORIGIN });
  assert.equal(missing.status, 401);
  assert.ok(missing.headers.get('www-authenticate')?.includes(metadata));
  const discovery = await local(metadata);
  assert.equal(discovery.status, 200);
  assert.deepEqual(await discovery.json(), {
    resource, authorization_servers: [env.MCP_ISSUER], scopes_supported: ['cards:read', 'summary:read', 'reports:read'],
  });
  assert.equal(verify.mock.callCount(), 0);
  for (const [subject, status] of [['wrong-client', 403], ['unmapped', 401]] as const) {
    const response = await post({ authorization: 'Bearer ' + subject });
    assert.equal(response.status, status);
    assert.equal(await response.text(), '');
  }
});

test('Daily access alone cannot disclose a calendar report.', async t => {
  const { connect } = await fixture(t);
  const client = await connect('daily-only');
  const date = '2026-12-21';
  const daily = await client.callTool({ name: 'get_summary', arguments: { date } });
  assert.deepEqual(daily.structuredContent, { count: 1, totalMinutes: 25 });
  const report = await client.callTool({ name: 'get_period_summary', arguments: { date, period: 'month' } });
  assert.equal(report.isError, true);
  assert.equal(report.structuredContent, undefined);
  assert.match(JSON.stringify(report._meta?.['mcp/www_authenticate']), /reports:read/);
});

test('The staging SDK isolates the synthetic accounts and cannot invoke hidden tools even with broad grants.', async t => {
  const { connect } = await fixture(t);
  const first = await connect(env.MCP_SUBJECT_A);
  const second = await connect(env.MCP_SUBJECT_B);
  async function cards(client: Client) {
    const result = await client.callTool({ name: 'list_cards', arguments: {} });
    const data = result.structuredContent;
    assert.ok(!result.isError && data && typeof data === 'object' && 'cards' in data);
    assert.ok(Array.isArray(data.cards) && data.cards.length);
    return data.cards.map(card => card.id);
  }
  const a = await cards(first);
  const b = await cards(second);
  assert.ok(!a.some(id => b.includes(id)));
  const tools = await assertReadOnly(first, a[0]);
  assert.deepEqual(tools.find(tool => tool.name === 'get_period_summary')?._meta?.securitySchemes,
    [{ type: 'oauth2', scopes: ['reports:read'] }]);
  const day = { date: '2026-12-21' };
  for (const [client, totalMinutes] of [[first, 25], [second, 10]] as const) {
    const summary = await client.callTool({ name: 'get_summary', arguments: day });
    assert.ok(!summary.isError);
    assert.deepEqual(summary.structuredContent, { count: 1, totalMinutes });
    assert.doesNotMatch(JSON.stringify(summary), /entryId|cardId|note/);
    for (const [period, start, end] of [['week', 21, 27], ['month', 1, 31]] as const) {
      const report = await client.callTool({ name: 'get_period_summary', arguments: { period, ...day } });
      assert.ok(!report.isError);
      const date = (d: number) => '2026-12-' + String(d).padStart(2, '0');
      const days = Array.from({ length: end - start + 1 }, (_, index) => {
        const current = start + index;
        return { date: date(current), count: current === 21 ? 1 : 0, totalMinutes: current === 21 ? totalMinutes : 0 };
      });
      assert.deepEqual(report.structuredContent, {
        period, from: date(start), through: date(end), count: 1, totalMinutes, days,
      });
      assert.doesNotMatch(JSON.stringify(report), /entryId|cardId|note/);
    }
  }
});
