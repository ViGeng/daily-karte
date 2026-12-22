import { randomBytes } from 'node:crypto';
import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import type { JWKS } from 'oidc-provider';
import { createAuthorization } from './access/authorization.ts';
import { createResource, oauthEndpoint, type Resource } from './access/resource.ts';
import { signInPage, signInPolicy } from './access/signin.ts';
import { scopes, ServiceError, type Journal } from './contracts.ts';
import { createHttpHandler } from './http.ts';

export const clientId = 'https://chatgpt.com/oauth/client.json';
const redirectUrl = 'https://chatgpt.com/connector_platform_oauth_redirect';
const service = 'daily-karte-mcp-chatgpt';
const tools = ['list_cards'] as const;
const permissions = [scopes.list_cards];
const journal: Journal = {
  async cards() {
    return [{ id: 'sample-reading', name: 'Sample reading', duration: 25, icon: 'book', color: 'sage' }];
  },
  async summary() { throw new ServiceError('DENIED'); },
  async record() { throw new ServiceError('DENIED'); },
};

type Sample = {
  origin: string;
  projectId: string;
  verifyLogin: (value: string) => Promise<{ uid: string }>;
  clientJwks?: JWKS;
};

async function sendWebConfig(projectId: string, res: ServerResponse) {
  // Firebase Hosting owns the public browser configuration. The image contains no copy.
  const response = await fetch('https://' + projectId + '.web.app/__/firebase/init.json', {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
    return res.writeHead(503).end();
  }
  res.writeHead(200, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  }).end(Buffer.from(await response.arrayBuffer()));
}

type Connection = Sample & {
  permissions: string[];
  link: (subject: string, uid: string) => Promise<void>;
  access: (options: Pick<Parameters<typeof createResource>[0], 'resource' | 'issuer' | 'jwksUrl' | 'verifyClaims'>) => Resource;
  handler: (access: Resource) => RequestListener;
  owner?: RequestListener;
  renewal?: Parameters<typeof createAuthorization>[0]['renewal'];
};

export async function createConnection(options: Connection) {
  const { origin, projectId, verifyLogin, clientJwks, permissions, link, owner } = options;
  const base = oauthEndpoint(origin);
  if (base.origin !== origin || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) {
    throw new Error('The connection requires a fixed origin and Firebase project.');
  }
  const resource = origin + '/mcp';
  const authorization = await createAuthorization({
    issuer: origin, resource, clientId, redirectUrl, scopes: permissions, verifyLogin, clientJwks,
    link, renewal: options.renewal,
    render(res, prompt, requested) {
      const nonce = randomBytes(18).toString('base64url');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': signInPolicy(projectId, nonce),
        'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      }).end(signInPage(projectId, nonce, prompt, owner ? { requested, renewable: !!options.renewal } : undefined));
    },
  });
  const access = options.access({
    issuer: origin, resource, jwksUrl: origin + '/jwks', verifyClaims: authorization.verifyClaims,
  });
  access.metadata.scopes_supported = permissions;
  const mcp = options.handler(access);
  return createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (req, res) => {
    if (req.headers.host !== base.host) return res.writeHead(403).end();
    if (req.url === '/firebase-config' && req.method === 'GET') {
      return void sendWebConfig(projectId, res).catch(() => {
        if (res.headersSent) res.destroy();
        else res.writeHead(503).end();
      });
    }
    if (req.url === '/.well-known/oauth-protected-resource') req.url = access.metadataPath;
    if (req.url === '/mcp' || req.url === access.metadataPath || req.url === '/health') return mcp(req, res);
    if (owner && (req.url === '/review' || req.url?.startsWith('/review/'))) return owner(req, res);
    authorization.handle(req, res);
  });
}

export function createSampleServer(options: Sample) {
  return createConnection({
    ...options, permissions,
    async link() { /* All signed-in users see the same synthetic card. */ },
    access: settings => createResource({
      ...settings, lookup: async (_issuer, _subject, client) => client === clientId ? 'sample' : undefined,
    }),
    handler: resource => createHttpHandler({ staging: { origin: options.origin, tools }, resource, journal }),
  });
}

export function cloudSettings(env: NodeJS.ProcessEnv) {
  const { MCP_ORIGIN: origin = '', MCP_FIREBASE_PROJECT: projectId = '', PORT: port = '' } = env;
  if (env.K_SERVICE !== service || env.K_CONFIGURATION !== service || !env.K_REVISION?.startsWith(service + '-')
      || env.MCP_MODE !== 'chatgpt-sample' || env.TZ !== 'Europe/Berlin'
      || env.FIREBASE_AUTH_EMULATOR_HOST !== undefined || env.FIRESTORE_EMULATOR_HOST !== undefined
      || !/^https:\/\/daily-karte-mcp-chatgpt-[0-9]+\.europe-west3\.run\.app$/.test(origin)
      || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)
      || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('Invalid sample settings.');
  return { origin, projectId, port: Number(port) };
}

async function start() {
  const { origin, projectId, port } = cloudSettings(process.env);
  const firebase = getAuth(initializeApp({
    projectId,
    credential: { async getAccessToken() { throw new Error('This sample has no cloud data access.'); } },
  }));
  const server = await createSampleServer({
    origin, projectId,
    async verifyLogin(value) {
      // Only a recent Google sign-in can start the five-minute sample grant. No user lookup is needed.
      const user = await firebase.verifyIdToken(value);
      const age = Date.now() / 1000 - user.auth_time;
      if (user.firebase.sign_in_provider !== 'google.com' || !user.email_verified
        || !Number.isFinite(age) || age < -30 || age > 300) throw new ServiceError('UNAUTHENTICATED');
      return { uid: user.uid };
    },
  });
  server.listen(port, '0.0.0.0');
  process.once('SIGTERM', () => {
    server.close();
    setTimeout(() => server.closeAllConnections(), 8000).unref();
  });
}

if (import.meta.main) {
  start().catch(() => {
    console.error('The ChatGPT sample could not start.');
    process.exitCode = 1;
  });
}
