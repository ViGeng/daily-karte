import { createLocalJWKSet, jwtVerify } from 'jose';
import type { JSONWebKeySet, JWTVerifyGetKey } from 'jose';

import { scopes, ServiceError } from '../contracts.ts';
import type { Action, Identity, Principal } from '../contracts.ts';

type VerifierOptions = {
  issuer: string;
  audience: string;
  /** The clock returns milliseconds since the Unix epoch, like Date.now(). */
  now?: () => number;
};

type Account = string | { uid: string; linkId: string } | undefined;
export type AccountLookup = (issuer: string, subject: string, clientId: string) => Promise<Account>;

type IdentityOptions = VerifierOptions & {
  lookup: AccountLookup;
  verifyClaims: (raw: string) => Promise<Record<string, unknown>>;
};

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s\p{Cc}]+$/u.test(value);
}

function requireHttps(value: string) {
  if (!identifier(value) || !/^https:\/\/[^/\\@?#]+(?:\/[^\\?#]*)?$/i.test(value) || !URL.canParse(value)) {
    throw new TypeError('The resource and issuer must be HTTPS URLs without user info, queries or fragments.');
  }
}

export function resourceMetadata(resource: string, issuer: string) {
  requireHttps(resource);
  requireHttps(issuer);
  return {
    resource,
    authorization_servers: [issuer],
    scopes_supported: Object.values(scopes),
  };
}

/** The host selects an offline set or a pinned issuer's remote resolver. */
export function createJoseVerifier({
  issuer, audience, jwks, now = Date.now,
}: VerifierOptions & { jwks: JSONWebKeySet | JWTVerifyGetKey }): IdentityOptions['verifyClaims'] {
  requireHttps(issuer);
  requireHttps(audience);
  const resolve = typeof jwks === 'function' ? jwks : createLocalJWKSet(jwks);
  return async (raw) => {
    const { payload } = await jwtVerify(raw, resolve, {
      issuer,
      audience,
      typ: 'at+jwt',
      algorithms: ['RS256', 'ES256'],
      requiredClaims: ['sub', 'exp', 'iat', 'jti', 'client_id', 'scope'],
      currentDate: new Date(now()),
    });
    return payload;
  };
}

function validAt({ exp, nbf, iat }: Record<string, unknown>, seconds: number): boolean {
  return Number.isFinite(seconds) && typeof exp === 'number' && Number.isFinite(exp) && exp > seconds
    && [nbf, iat].every(date => date === undefined
      || (typeof date === 'number' && Number.isFinite(date) && date <= seconds));
}

function grants(scope: unknown): string[] {
  const values = typeof scope === 'string' ? scope.split(' ') : [];
  // RFC 6749 excludes spaces, double quotes and backslashes from each scope name.
  if (!values.length || !values.every(value => /^[\x21\x23-\x5B\x5D-\x7E]+$/.test(value))) {
    throw new ServiceError('UNAUTHENTICATED');
  }
  const supported = Object.values(scopes);
  return [...new Set(values.filter(value => supported.includes(value)))];
}

export function createIdentity({
  issuer, audience, lookup, verifyClaims, now = Date.now,
}: IdentityOptions): Identity {
  if (!identifier(issuer) || !identifier(audience)) {
    throw new TypeError('The issuer and audience must be explicit identifiers.');
  }

  return {
    async verify(authorization) {
      const match = typeof authorization === 'string' && /^Bearer +([a-z0-9._~+/-]+=*)$/i.exec(authorization);
      if (!match) throw new ServiceError('UNAUTHENTICATED');

      let claims: Record<string, unknown>;
      try {
        claims = await verifyClaims(match[1]);
      } catch {
        throw new ServiceError('UNAUTHENTICATED');
      }
      if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
        throw new ServiceError('UNAUTHENTICATED');
      }

      const { iss, aud, sub, client_id: clientId, scope } = claims;
      const audiences = Array.isArray(aud) ? aud : [aud];
      if (iss !== issuer || !audiences.every(identifier) || !audiences.includes(audience)
        || !identifier(sub) || !identifier(clientId) || !validAt(claims, now() / 1000)) {
        throw new ServiceError('UNAUTHENTICATED');
      }
      const allowed = grants(scope);

      // Unlinking takes effect on the next request because the binding is never cached.
      let account: Account;
      try {
        account = await lookup(issuer, sub, clientId);
      } catch {
        throw new ServiceError('UNAVAILABLE');
      }
      const uid = typeof account === 'string' ? account : account?.uid;
      if (!identifier(uid)) throw new ServiceError('UNAUTHENTICATED');
      if (!allowed.length) throw new ServiceError('DENIED');
      const caller = { uid, clientId, scopes: allowed };
      return typeof account === 'object' ? { ...caller, linkId: account.linkId } : caller;
    },
  };
}

/**
 * The router checks this grant before policy. A sensitive query or changed merge
 * stays pending or denied until the member confirms that exact request through
 * a separate authenticated review channel. Assistant input cannot grant approval.
 */
export function requireScope(caller: Principal, action: Action): void {
  if (!caller.scopes.includes(scopes[action])) throw new ServiceError('DENIED');
}
