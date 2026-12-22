import { createEntry, type Card } from 'daily-karte';
import { createResource } from './access/resource.ts';
import { scopes, ServiceError, type Journal, type Seed } from './contracts.ts';
import { createHttpServer } from './http.ts';
import { MemoryJournal } from './store/index.ts';

type Environment = Record<string, string | undefined>;
const readTools = ['list_cards', 'get_summary', 'get_period_summary'] as const;
const readScopes = readTools.map(name => scopes[name]);
const service = 'daily-karte-mcp-staging';

function settings(env: Environment) {
  const origin = env.MCP_ORIGIN ?? '';
  if (env.K_SERVICE !== service || env.TZ !== 'Europe/Berlin'
      || !/^[1-9]\d{0,4}$/.test(env.PORT ?? '') || Number(env.PORT) > 65535
      || !/^https:\/\/daily-karte-mcp-staging-[0-9]+\.[a-z][a-z0-9-]+\.run\.app$/.test(origin)) {
    throw new Error('Invalid staging service, zone, port or origin.');
  }
  const proxyHost = env.MCP_IAM_PROXY_HOST;
  if (proxyHost !== undefined && (env.MCP_MODE !== 'private-iam-fixture'
      || !/^daily-karte-mcp-staging-[a-z0-9-]+\.a\.run\.app$/.test(proxyHost))) {
    throw new Error('Invalid IAM proxy host.');
  }
  return { origin, proxyHost, tools: readTools };
}

function sample(id: string, name: string, duration: number): Seed {
  const card: Card = { id, name, duration, icon: 'book', color: 'sage' };
  const now = Date.parse('2026-12-21T12:00:00+01:00');
  return { cards: [card], entries: [createEntry(card, { now, duration })] };
}

function syntheticJournal(): Journal {
  const data = new MemoryJournal({
    'sample-a': sample('sample-reading', 'Sample reading', 25),
    'sample-b': sample('sample-walk', 'Sample walk', 10),
  });
  return {
    cards: uid => data.cards(uid),
    summary: (uid, day) => data.summary(uid, day),
    async record() { throw new ServiceError('DENIED'); },
  };
}

export function createStagingServer(env: Environment, verifyClaims?: (raw: string) => Promise<Record<string, unknown>>) {
  const staging = settings(env);
  const journal = syntheticJournal();
  // Cloud Run IAM authenticates the invoker before this fixture runs. It cannot select a real account.
  if (env.MCP_MODE === 'private-iam-fixture') {
    if (!env.K_REVISION?.startsWith(service + '-') || env.K_CONFIGURATION !== service || verifyClaims) {
      throw new Error('The IAM fixture requires a dedicated Cloud Run revision.');
    }
    return createHttpServer({
      staging, journal,
      identity: { verify: async () => ({
        uid: 'sample-a', clientId: 'private-test', scopes: readScopes, policy: { get_period_summary: 'allow' },
      }) },
    });
  }

  const { MCP_ISSUER: issuer, MCP_JWKS_URL: jwksUrl, MCP_CLIENT_ID: clientId,
    MCP_SUBJECT_A: first, MCP_SUBJECT_B: second } = env;
  if (env.MCP_MODE !== 'isolated-staging' || !issuer || !jwksUrl || !clientId || !first || !second
      || first === second || [first, second, clientId].some(value => /\s/.test(value))) {
    throw new Error('The OAuth test settings are incomplete.');
  }
  const resource = createResource({
    resource: staging.origin + '/mcp', issuer, jwksUrl, verifyClaims,
    lookup: async (_, subject) => subject === first ? 'sample-a' : subject === second ? 'sample-b' : undefined,
    readPolicy: async () => ({ get_period_summary: 'allow', record_activity: 'deny', merge_activity: 'deny' }),
  });
  const identity = resource.identity;
  resource.metadata.scopes_supported = readScopes;
  resource.identity = {
    async verify(header) {
      const caller = await identity.verify(header);
      const allowed = caller.scopes.filter(scope => readScopes.includes(scope));
      if (caller.clientId !== clientId || !allowed.length) throw new ServiceError('DENIED');
      return { ...caller, scopes: allowed };
    },
  };
  return createHttpServer({ staging, resource, journal });
}

export function startStaging(env: Environment, address: '127.0.0.1' | '0.0.0.0') {
  const server = createStagingServer(env);
  const stop = () => {
    server.close();
    setTimeout(() => server.closeAllConnections(), 8000).unref();
  };
  process.once('SIGTERM', stop);
  server.once('close', () => process.removeListener('SIGTERM', stop));
  return server.listen(Number(env.PORT), address);
}

if (import.meta.main) {
  try {
    startStaging(process.env, '0.0.0.0').once('error', () => {
      console.error('The staging listener could not start.');
      process.exitCode = 1;
    });
  } catch {
    console.error('The isolated staging configuration is invalid.');
    process.exitCode = 1;
  }
}
