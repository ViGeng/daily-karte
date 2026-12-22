import { createRemoteJWKSet } from 'jose';
import { scopes, ServiceError, type Action, type Identity, type Principal } from '../contracts.ts';
import { createIdentity, createJoseVerifier, resourceMetadata, type AccountLookup } from './index.ts';

export type Resource = {
  identity: Identity;
  metadata: {
    resource: string;
    authorization_servers: string[];
    scopes_supported: string[];
  };
  metadataPath: string;
  challenge: string;
  insufficientScope: (action: Action) => string;
};

type Options = {
  resource: string;
  issuer: string;
  jwksUrl: string;
  lookup: AccountLookup;
  readPolicy?: (uid: string, clientId: string) => Promise<NonNullable<Principal['policy']>>;
  verifyClaims?: (raw: string) => Promise<Record<string, unknown>>;
  now?: () => number;
};

export function oauthEndpoint(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(value)
    || (value !== url.href && value !== url.origin)) {
    throw new TypeError('The OAuth endpoint must use a canonical HTTPS URL.');
  }
  return url;
}

export function createResource({
  resource, issuer, jwksUrl, lookup, readPolicy, verifyClaims, now = Date.now,
}: Options): Resource {
  const audience = oauthEndpoint(resource);
  oauthEndpoint(issuer);
  const jwks = createRemoteJWKSet(oauthEndpoint(jwksUrl), { timeoutDuration: 3000 });
  const metadata = resourceMetadata(resource, issuer);
  const metadataPath = '/.well-known/oauth-protected-resource'
    + (audience.pathname === '/' ? '' : audience.pathname);

  // Only trusted startup configuration selects the issuer and its signing endpoint.
  const verify = verifyClaims ?? createJoseVerifier({ issuer, audience: resource, jwks, now });
  const identity = createIdentity({ issuer, audience: resource, lookup, verifyClaims: verify, now });
  const bearer = `Bearer resource_metadata="${audience.origin}${metadataPath}"`;
  return {
    identity: {
      async verify(authorization) {
        const principal = await identity.verify(authorization);
        if (!readPolicy) return principal;
        try {
          const policy = await readPolicy(principal.uid, principal.clientId);
          if (policy && Object.getPrototypeOf(policy) === Object.prototype
              && Object.entries(policy).every(([key, value]) => Object.hasOwn(scopes, key)
                && ['allow', 'ask', 'deny'].includes(value))) {
            return { ...principal, policy: { ...policy } };
          }
        } catch {
          // A failed preference lookup must never silently restore permissive defaults.
        }
        throw new ServiceError('UNAVAILABLE');
      },
    },
    metadata,
    metadataPath,
    challenge: `${bearer}, scope="${scopes.list_cards}"`,
    insufficientScope(action) {
      const required = action === 'merge_activity'
        ? [scopes.record_activity, scopes.merge_activity] : [scopes[action]];
      return `${bearer}, scope="${required.join(' ')}", error="insufficient_scope", `
        + 'error_description="This operation requires an additional permission."';
    },
  };
}
