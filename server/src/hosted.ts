import { randomUUID } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import type { JWKS } from 'oidc-provider';
import { z } from 'zod';
import { createLinkedResource, linkAccount, linkId } from './access/links.ts';
import { clientId, createConnection } from './chatgpt.ts';
import { scopes, ServiceError, tools } from './contracts.ts';
import { identifier } from './domain/index.ts';
import { createHttpHandler } from './http.ts';
import { createOwnerHandler, type OwnerAuth } from './owner.ts';
import { ChatDrafts } from './policy/drafts.ts';
import { HostedApprovals } from './policy/captures.ts';
import { takeRequest } from './policy/quota.ts';
import { FirestoreJournal } from './store/index.ts';

type Hosted = {
  origin: string;
  projectId: string;
  db: Firestore;
  auth: OwnerAuth & {
    getUser(uid: string): Promise<{
      uid: string;
      disabled: boolean;
      emailVerified: boolean;
      providerData: { providerId: string }[];
      tokensValidAfterTime?: string;
    }>;
  };
  allowedUids: readonly string[];
  requestsPerMinute: number;
  readOnly?: boolean;
  clientJwks?: JWKS;
};

export async function createHostedServer(options: Hosted) {
  const { db, origin, projectId, auth, clientJwks, requestsPerMinute } = options;
  const owners = new Set(z.array(identifier).min(1).parse(options.allowedUids));
  if (process.env.TZ !== 'Europe/Berlin' || !Number.isSafeInteger(requestsPerMinute)
    || requestsPerMinute < 1 || requestsPerMinute > 600) throw new Error('Invalid journal settings.');
  const enabled = tools.filter(tool => !options.readOnly || tool !== 'record_activity');
  const account = z.object({
    uid: identifier, sub: identifier, aud: z.literal(projectId),
    iss: z.literal('https://securetoken.google.com/' + projectId),
    auth_time: z.int(), email_verified: z.literal(true),
    firebase: z.object({ sign_in_provider: z.literal('google.com') }),
  });
  async function verify(value: string) {
    const user = account.parse(await auth.verifyIdToken(value, true));
    const age = Date.now() / 1000 - user.auth_time;
    if (user.uid !== user.sub || !owners.has(user.uid) || age < -30 || age > 300) {
      throw new ServiceError('UNAUTHENTICATED');
    }
    return user;
  }
  const approvals = new HostedApprovals();
  const owner = createOwnerHandler(approvals, { verifyIdToken: verify }, projectId, origin);
  return createConnection({
    origin, projectId, verifyLogin: verify, clientJwks, owner,
    renewal: {
      db,
      async active(subject, issuedAt) {
        const ref = linkId({ issuer: origin, subject, clientId });
        const link = (await db.collection('mcpAccountLinks').doc(ref).get()).data();
        if (link?.active !== true || !owners.has(link.uid)) return false;
        const user = await auth.getUser(link.uid);
        return user.uid === link.uid && !user.disabled && user.emailVerified
          && user.providerData.some(provider => provider.providerId === 'google.com')
          && Number.isFinite(issuedAt) && issuedAt * 1000 >= Date.parse(user.tokensValidAfterTime ?? '');
      },
    },
    permissions: enabled.map(name => scopes[name]),
    link: (subject, uid) => linkAccount(db, { issuer: origin, subject, clientId, uid }),
    access(settings) {
      const access = createLinkedResource({ ...settings, db, clientId, allowRecord: !options.readOnly });
      const { identity } = access;
      access.identity = {
        async verify(header) {
          const caller = await identity.verify(header);
          if (!owners.has(caller.uid)) throw new ServiceError('DENIED');
          return { ...caller, currentWeekOnly: true };
        },
      };
      return access;
    },
    handler: resource => createHttpHandler({
      resource, staging: { origin, tools: enabled }, journal: new FirestoreJournal(db, { requireLink: true }),
      approvals, drafts: options.readOnly ? undefined : new ChatDrafts(), reviewUrl: origin + '/review',
      takeRequest: uid => takeRequest(db, uid, requestsPerMinute),
      audit(tool, result, elapsedMs, storageMs) {
        console.info(JSON.stringify({ requestId: randomUUID(), tool, result, elapsedMs, storageMs }));
      },
    }),
  });
}

const service = 'daily-karte-mcp-journal';
export function hostedSettings(env: NodeJS.ProcessEnv) {
  const { MCP_ORIGIN: origin = '', MCP_FIREBASE_PROJECT: projectId = '', PORT: port = '',
    MCP_OWNER_UID: uid = '', MCP_RECORDING: recording,
    MCP_REQUESTS_PER_MINUTE: limit = '' } = env;
  if (env.K_SERVICE !== service || env.K_CONFIGURATION !== service || !env.K_REVISION?.startsWith(service + '-')
      || env.MCP_MODE !== 'owner-journal' || env.TZ !== 'Europe/Berlin'
      || env.FIREBASE_AUTH_EMULATOR_HOST !== undefined || env.FIRESTORE_EMULATOR_HOST !== undefined
      || !/^https:\/\/daily-karte-mcp-journal-[0-9]+\.europe-west3\.run\.app$/.test(origin)
      || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) || !identifier.safeParse(uid).success
      || (recording !== 'review' && recording !== 'disabled')
      || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 600
      || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('Invalid hosted settings.');
  return {
    origin, projectId, allowedUids: [uid], port: Number(port), requestsPerMinute: Number(limit),
    readOnly: recording === 'disabled',
  };
}

async function start() {
  const settings = hostedSettings(process.env);
  const app = initializeApp({ projectId: settings.projectId });
  const db = new Firestore({ projectId: settings.projectId, preferRest: true });
  const server = await createHostedServer({ ...settings, db, auth: getAuth(app) });
  server.listen(settings.port, '0.0.0.0');
  process.once('SIGTERM', () => {
    const deadline = setTimeout(() => server.closeAllConnections(), 7500);
    server.close(async () => {
      clearTimeout(deadline);
      await Promise.allSettled([db.terminate(), deleteApp(app)]);
    });
  });
}

if (import.meta.main) {
  start().catch(() => {
    console.error('The journal service could not start.');
    process.exitCode = 1;
  });
}
