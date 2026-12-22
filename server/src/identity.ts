import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRemoteJWKSet, customFetch } from 'jose';
import { createAuthorization } from './access/authorization.ts';
import { createEmulatorAuth } from './access/firebase.ts';
import { createJoseVerifier } from './access/index.ts';
import { linkAccount } from './access/links.ts';
import { scopes } from './contracts.ts';
import { openLocalDatabase, startLinkedPilot } from './linked.ts';

export async function startIdentityPilot() {
  const issuer = 'https://identity.example';
  const clientId = 'pilot-' + randomUUID();
  const resource = 'https://journal.example/mcp';
  const redirectUrl = 'https://client.example/callback';
  const jwksUrl = issuer + '/jwks';
  const db = openLocalDatabase();
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 });
  let firebase: ReturnType<typeof createEmulatorAuth> | undefined;
  let linked: Awaited<ReturnType<typeof startLinkedPilot>> | undefined;
  async function close() {
    server.closeAllConnections();
    await Promise.all([server[Symbol.asyncDispose](), linked?.close(), firebase?.close(), db.terminate()]);
  }
  try {
    firebase = createEmulatorAuth();
    const ownerAuth = firebase.auth;
    const authorization = await createAuthorization({
      issuer, clientId, resource, redirectUrl,
      scopes: [scopes.list_cards, scopes.get_summary, scopes.get_period_summary],
      verifyLogin: value => ownerAuth.verifyIdToken(value, true),
      link: (subject, uid) => linkAccount(db, { issuer, clientId, subject, uid }),
    });
    server.on('request', authorization.handle);
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The local issuer is unavailable.');
    const issuerPort = address.port;
    const jwks = createRemoteJWKSet(new URL(jwksUrl), {
      [customFetch](url, init) {
        if (url !== jwksUrl) throw new Error('Unexpected discovery URL.');
        return fetch('http://127.0.0.1:' + issuerPort + '/jwks', { ...init, redirect: 'error' });
      },
    });
    const verifyClaims = createJoseVerifier({ issuer, audience: resource, jwks });
    linked = await startLinkedPilot({ ownerAuth, issuer, resource, clientId, jwksUrl, verifyClaims });
    return { ...linked, issuerPort, issuer, resource, clientId, redirectUrl, close };
  } catch (error) {
    await close();
    throw error;
  }
}
