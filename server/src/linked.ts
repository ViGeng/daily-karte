import { once } from 'node:events';
import type { Server } from 'node:http';
import { Firestore } from '@google-cloud/firestore';
import { createLinkedResource } from './access/links.ts';
import { createHttpServer } from './http.ts';
import { createOwnerServer, type OwnerAuth } from './owner.ts';
import { FirestoreReportApprovals } from './policy/reports.ts';
import { FirestoreJournal } from './store/index.ts';

const projectId = 'demo-daily-karte';
type Options = Required<Omit<Parameters<typeof createLinkedResource>[0], 'db' | 'now' | 'allowRecord'>> & {
  ownerAuth: OwnerAuth;
  timeoutMs?: number;
};

// No default project, network fallback or caller-supplied database is valid in this pilot.
export function openLocalDatabase() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const local = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(host ?? '');
  if (!local || Number(local[1]) > 65535) throw new Error('A loopback Firestore emulator is required.');
  return new Firestore({ projectId, host, ssl: false });
}

async function listen(server: Server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The local listener is unavailable.');
  return address.port;
}

export async function startLinkedPilot({ ownerAuth, timeoutMs, ...oauth }: Options) {
  if (process.env.TZ !== 'Europe/Berlin') throw new Error('The pilot uses the Europe/Berlin calendar.');
  if (new URL(oauth.resource).pathname !== '/mcp') throw new Error('The protected resource must end in /mcp.');
  if (typeof oauth.verifyClaims !== 'function' || typeof ownerAuth?.verifyIdToken !== 'function') {
    throw new Error('The pilot requires separate local OAuth and owner verifiers.');
  }
  const db = openLocalDatabase();
  const servers: Server[] = [];
  async function close() {
    await Promise.all(servers.map(async server => {
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    }));
    await db.terminate();
  }
  try {
    const resource = createLinkedResource({ ...oauth, db, allowRecord: false });
    const approvals = new FirestoreReportApprovals(db, { timeoutMs });
    const mcp = createHttpServer({
      resource, approvals, journal: new FirestoreJournal(db),
      tools: ['list_cards', 'get_summary', 'get_period_summary'],
    });
    const owner = createOwnerServer(approvals, ownerAuth, projectId);
    servers.push(mcp, owner);
    const mcpPort = await listen(mcp);
    const ownerPort = await listen(owner);
    return { mcpPort, ownerPort, close };
  } catch (error) {
    await close();
    throw error;
  }
}
