import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { exportJWK, generateKeyPair } from 'jose';
import Provider, { errors, type InteractionResults, type JWKS } from 'oidc-provider';
import { z } from 'zod';
import { identifier } from '../domain/index.ts';
import { grantAdapter, maximumLifetime, type Renewal } from './grants.ts';
import { createJoseVerifier } from './index.ts';
import { oauthEndpoint } from './resource.ts';

type Options = {
  issuer: string;
  resource: string;
  redirectUrl: string;
  clientId: string;
  scopes: string[];
  verifyLogin: (value: string) => Promise<{ uid: string; auth_time?: number }>;
  link: (subject: string, uid: string) => Promise<void>;
  clientJwks?: JWKS;
  renewal?: Renewal;
  render?: (response: ServerResponse, prompt: 'login' | 'consent', requested: string[]) => void;
};

const input = z.strictObject({ decision: z.enum(['allow', 'deny']) });
const discovery = ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration'];
const segment = '[a-zA-Z0-9_-]+';
const interaction = new RegExp('^/interaction/(' + segment + ')$');
const resume = new RegExp('^/auth/' + segment + '$');

async function readDecision(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return;
  let body = '';
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (body.length + chunk.length > 512) return;
    body += chunk;
  }
  try {
    return input.parse(JSON.parse(body)).decision;
  } catch {
    return;
  }
}

function remaining(exp?: number) {
  const ttl = (exp ?? 0) - Math.floor(Date.now() / 1000);
  if (ttl < 1 || ttl > maximumLifetime) throw new errors.InvalidGrant();
  return ttl;
}

export async function createAuthorization(options: Options) {
  const { issuer, clientId, resource, redirectUrl, scopes, render, renewal } = options;
  if (renewal && !render) throw new TypeError('Renewal requires a signed client.');
  const origin = oauthEndpoint(issuer);
  oauthEndpoint(resource);
  oauthEndpoint(redirectUrl);
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  const method = render ? 'private_key_jwt' : 'none';
  const clientVerification = render
    ? options.clientJwks ? { jwks: options.clientJwks } : { jwks_uri: 'https://chatgpt.com/oauth/jwks.json' }
    : {};
  const provider = new Provider(issuer, {
    clients: [{
      client_id: clientId, redirect_uris: [redirectUrl],
      grant_types: renewal ? ['authorization_code', 'refresh_token'] : ['authorization_code'],
      response_types: ['code'], token_endpoint_auth_method: method, id_token_signed_response_alg: 'ES256',
      ...clientVerification, ...(render && { token_endpoint_auth_signing_alg: 'RS256' }),
    }],
    jwks: { keys: [{ ...await exportJWK(privateKey), kid: randomUUID(), use: 'sig', alg: 'ES256' }] },
    cookies: { keys: [randomBytes(32).toString('base64url')] },
    clientAuthMethods: [method],
    responseTypes: ['code'],
    pkce: { required: () => true },
    ...(renewal && {
      adapter: grantAdapter(issuer, renewal),
      expiresWithSession: () => false,
      issueRefreshToken: () => true,
      rotateRefreshToken: true,
      revokeGrantPolicy: () => true,
    }),
    ttl: {
      Interaction: 300, AuthorizationCode: 60, Session: 600, Grant: renewal ? maximumLifetime : 600,
      ...(renewal && { RefreshToken: ctx => remaining(ctx.oidc.grant?.exp) }),
    },
    features: {
      revocation: { enabled: !!renewal },
      devInteractions: { enabled: false },
      userinfo: { enabled: false },
      // Only the pinned metadata URL is registered. Discovery must never fetch an arbitrary client URL.
      clientIdMetadataDocument: { enabled: !!render, ack: 'draft-03', allowFetch: () => false },
      resourceIndicators: {
        enabled: true,
        defaultResource(ctx, client) {
          if (renewal && ctx.oidc.params?.grant_type === 'refresh_token' && client.clientId === clientId) return resource;
          throw new errors.InvalidTarget();
        },
        getResourceServerInfo(ctx, target, client) {
          const omitted = renewal && ctx.oidc.params?.grant_type === 'refresh_token'
            && ctx.oidc.params.resource === undefined;
          if (client.clientId !== clientId || target !== resource || (!omitted && ctx.oidc.params?.resource !== resource)) {
            throw new errors.InvalidTarget();
          }
          if (renewal) return {
            audience: resource, scope: scopes.join(' '), accessTokenFormat: 'opaque',
            accessTokenTTL: ctx.oidc.grant ? Math.min(300, remaining(ctx.oidc.grant.exp)) : 300,
          };
          return {
            audience: resource, scope: scopes.join(' '), accessTokenFormat: 'jwt',
            accessTokenTTL: 300, jwt: { sign: { alg: 'ES256' } },
          };
        },
      },
    },
    interactions: { url: (_ctx, details) => '/interaction/' + details.uid },
    findAccount: (_ctx, accountId) => ({ accountId, claims: () => ({ sub: accountId }) }),
    renderError(ctx) { ctx.type = 'text'; ctx.body = 'The authorization request could not be completed.'; },
  });
  provider.proxy = true;
  provider.silent = true;
  provider.use(async (ctx, next) => {
    await next();
    if (discovery.includes(ctx.path) && ctx.status === 200) {
      ctx.body = { ...ctx.body as object, scopes_supported: scopes };
    }
  });
  const handleOAuth = provider.callback();

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const end = (status: number) => res.writeHead(status).end();
    const json = (payload: unknown) =>
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    const local = '127.0.0.1:' + req.socket.localPort;
    if (render ? req.headers.host !== origin.host : req.headers.host !== local || req.socket.remoteAddress !== '127.0.0.1') {
      return end(403);
    }
    // Both the loopback transport and Cloud Run terminate at one configured HTTPS origin.
    req.headers.host = origin.host;
    req.headers['x-forwarded-host'] = origin.host;
    req.headers['x-forwarded-proto'] = 'https';
    delete req.headers.forwarded;
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) return end(400);
    const { pathname, searchParams } = new URL(req.url, issuer);
    const match = interaction.exec(pathname);
    if (!match) {
      const post = pathname === '/token' || (!!renewal && pathname === '/token/revocation');
      if (pathname === '/auth') {
        // Each new connection starts with an explicit sign-in and a fresh consent.
        if (render) delete req.headers.cookie;
        const requested = searchParams.get('scope')?.split(' ');
        if (!requested?.length || requested.some(s => !scopes.includes(s))
          || searchParams.get('resource') !== resource || !searchParams.get('state')
          || searchParams.get('client_id') !== clientId || searchParams.get('redirect_uri') !== redirectUrl
          || searchParams.get('code_challenge_method') !== 'S256' || !searchParams.get('code_challenge')) return end(400);
      } else if (!post && !discovery.includes(pathname) && pathname !== '/jwks'
          && !resume.test(pathname)) return end(404);
      if (req.method !== (post ? 'POST' : 'GET')) return end(405);
      return handleOAuth(req, res);
    }
    if (req.method !== 'GET' && req.method !== 'POST') return end(405);
    if (req.method === 'POST' && req.headers.origin !== issuer) return end(403);
    const details = await provider.interactionDetails(req, res).catch(() => undefined);
    if (!details || details.uid !== match[1]) return end(400);
    const { prompt, params, session } = details;
    const requested = typeof params.scope === 'string' ? params.scope.split(' ') : [];
    if (!['login', 'consent'].includes(prompt.name) || params.client_id !== clientId
        || params.resource !== resource || !requested.length || requested.some(s => !scopes.includes(s))) return end(403);
    if (req.method === 'GET') {
      if (render) return render(res, prompt.name === 'login' ? 'login' : 'consent', requested);
      return json({ prompt: prompt.name, clientId, scopes: requested });
    }
    const bearer = /^Bearer ([a-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization ?? '');
    const user = bearer && await options.verifyLogin(bearer[1]).catch(() => undefined);
    if (!user || !identifier.safeParse(user.uid).success) return end(401);
    const decision = await readDecision(req);
    if (!decision) return end(400);
    const subject = createHash('sha256').update(JSON.stringify([issuer, clientId, user.uid])).digest('hex');
    let result: InteractionResults;
    if (decision === 'deny') {
      result = { error: 'access_denied' };
    } else if (prompt.name === 'login') {
      result = { login: { accountId: subject, remember: false } };
    } else {
      if (session?.accountId !== subject) return end(403);
      const grant = new provider.Grant({ accountId: subject, clientId });
      if (renewal) {
        const now = Math.floor(Date.now() / 1000);
        if (!user.auth_time || !Number.isSafeInteger(user.auth_time)) return end(401);
        grant.iat = Math.min(now, user.auth_time);
        grant.exp = grant.iat + maximumLifetime;
      }
      grant.addResourceScope(resource, requested);
      await options.link(subject, user.uid);
      result = { consent: { grantId: await grant.save() } };
    }
    const settings = { mergeWithLastSubmission: prompt.name === 'consent' };
    if (render) return json({ continueTo: await provider.interactionResult(req, res, result, settings) });
    await provider.interactionFinished(req, res, result, settings);
  }
  async function opaqueClaims(value: string) {
    const token = await provider.AccessToken.find(value);
    if (!token || token.clientId !== clientId || token.aud !== resource || !token.scope || !token.exp) {
      throw new errors.InvalidGrant();
    }
    const grant = await provider.Grant.find(token.grantId);
    const granted = grant?.getResourceScope(resource).split(' ') ?? [];
    if (!grant?.exp || grant.clientId !== clientId || token.accountId !== grant.accountId
      || !token.scope.split(' ').every(scope => scopes.includes(scope) && granted.includes(scope))) {
      throw new errors.InvalidGrant();
    }
    return {
      iss: issuer, aud: resource, client_id: clientId, sub: token.accountId,
      iat: token.iat, exp: Math.min(token.exp, grant.exp), scope: token.scope,
    };
  }
  return {
    handle(req: IncomingMessage, res: ServerResponse) {
      handle(req, res).catch(() => {
        if (res.headersSent) res.destroy();
        else res.writeHead(503).end();
      });
    },
    verifyClaims: renewal ? opaqueClaims : createJoseVerifier({ issuer, audience: resource, jwks: async () => publicKey }),
  };
}
