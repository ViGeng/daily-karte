import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { cloudSettings, createSampleServer } from '../src/chatgpt.ts';
import { callback, connect, createChatGPTClient, listen, origin, resource } from './hosted-client.ts';

test('The hosted sample requires its own regional service and rejects emulator settings.', () => {
  const service = 'daily-karte-mcp-chatgpt';
  const origin = 'https://' + service + '-123.europe-west3.run.app';
  const env = {
    K_SERVICE: service, K_CONFIGURATION: service, K_REVISION: service + '-00001-sample',
    MCP_MODE: 'chatgpt-sample', MCP_ORIGIN: origin, MCP_FIREBASE_PROJECT: 'demo-daily-karte',
    PORT: '8080', TZ: 'Europe/Berlin',
  };
  assert.deepEqual(cloudSettings(env), { origin, projectId: env.MCP_FIREBASE_PROJECT, port: 8080 });
  for (const override of [
    { K_SERVICE: 'other' }, { K_CONFIGURATION: 'other' }, { K_REVISION: 'other-00001' },
    { MCP_MODE: 'private-iam-fixture' }, { MCP_FIREBASE_PROJECT: 'example.invalid' },
    { MCP_ORIGIN: origin + '.invalid' }, { MCP_ORIGIN: origin.replace('west3', 'west1') },
    { PORT: '65536' }, { TZ: 'UTC' }, { FIREBASE_AUTH_EMULATOR_HOST: '' }, { FIRESTORE_EMULATOR_HOST: '' },
  ]) assert.throws(() => cloudSettings({ ...env, ...override }));
});

test('Only the registered ChatGPT client can exchange a sample grant and read the synthetic card.', async t => {
  const login = randomUUID();
  const uid = randomUUID();
  const { clientJwks, begin } = await createChatGPTClient();
  const server = await createSampleServer({
    origin, projectId: 'demo-daily-karte',
    clientJwks,
    async verifyLogin(value: string) {
      if (value !== login) throw new Error('The local login is invalid.');
      return { uid };
    },
  });
  t.after(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const local = await listen(server);
  const discovery = '/.well-known/oauth-authorization-server';
  assert.equal((await local(discovery, { headers: { host: 'other.invalid' } })).status, 403);
  assert.equal((await local('/review/pending')).status, 404);
  const challenge = await local(resource, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(challenge.status, 401);
  const metadata = origin + '/.well-known/oauth-protected-resource/mcp';
  assert.ok(challenge.headers.get('www-authenticate')?.includes(metadata));
  const protectedResource = await (await local(metadata)).json();
  assert.equal(protectedResource.resource, resource);
  assert.deepEqual(protectedResource.authorization_servers, [origin]);
  assert.deepEqual(protectedResource.scopes_supported, ['cards:read']);
  const config = await (await local(discovery)).json();
  assert.equal(config.issuer, origin);
  assert.equal(config.authorization_endpoint, origin + '/auth');
  assert.equal(config.token_endpoint, origin + '/token');
  assert.equal(config.client_id_metadata_document_supported, true);
  assert.equal(config.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(config.token_endpoint_auth_methods_supported, ['private_key_jwt']);
  assert.deepEqual(config.scopes_supported, ['cards:read']);
  assert.deepEqual(config.code_challenge_methods_supported, ['S256']);
  const { params, signIn } = begin('cards:read');
  for (const [name, value] of Object.entries({
    client_id: 'https://other.invalid/client.json', redirect_uri: callback + '/other',
    resource: origin + '/other', scope: 'reports:read', code_challenge_method: 'plain', code_challenge: '',
  })) {
    const invalid = new URLSearchParams(params);
    invalid.set(name, value);
    assert.equal((await local('/auth?' + invalid)).status, 400);
  }
  const exchange = await signIn(local, login, 'Allow sample access');
  assert.ok([400, 401].includes((await exchange(false)).status));
  const response = await exchange(true);
  assert.equal(response.status, 200);
  const grant = await response.json();
  assert.ok(grant.access_token && grant.scope === 'cards:read' && !grant.refresh_token);
  const client = await connect(local, grant.access_token);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['list_cards']);
  assert.ok(tools[0].annotations?.readOnlyHint);
  const result = await client.callTool({ name: 'list_cards', arguments: {} });
  assert.deepEqual(result.structuredContent, {
    cards: [{ id: 'sample-reading', name: 'Sample reading', duration: 25 }],
  });
  const replay = await exchange(true);
  assert.equal(replay.status, 400);
  assert.ok((await replay.json()).error === 'invalid_grant');
});
