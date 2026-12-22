import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { oauthEndpoint } from './access/resource.ts';
import { reviewPage } from './access/review-page.ts';
import { identifier } from './domain/index.ts';
import type { FirestoreReportApprovals, PendingReport } from './policy/reports.ts';

// The host supplies its own Firebase Admin verifier. The MCP grant cannot authorize a decision.
export type OwnerAuth = {
  verifyIdToken(value: string, checkRevoked: true): Promise<unknown>;
};
type Queue = Pick<FirestoreReportApprovals, 'decide'> & {
  list(uid: string): Promise<Array<PendingReport>>;
};
const decision = z.strictObject({ id: z.uuidv4(), decision: z.enum(['allow', 'deny']) });
const maxBody = 1024;

export function createOwnerServer(queue: Queue, auth: OwnerAuth, projectId: string) {
  return createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, ownerRoutes(queue, auth, projectId));
}

export function createOwnerHandler(queue: Queue, auth: OwnerAuth, projectId: string, origin: string) {
  const base = oauthEndpoint(origin);
  if (base.origin !== origin) throw new TypeError('The review page requires a fixed HTTPS origin.');
  return ownerRoutes(queue, auth, projectId, base);
}

function ownerRoutes(queue: Queue, auth: OwnerAuth, projectId: string, hosted?: URL) {
  const account = z.object({
    aud: z.literal(projectId),
    iss: z.literal('https://securetoken.google.com/' + projectId),
    uid: identifier,
    sub: identifier,
    firebase: z.object({ sign_in_provider: z.string().min(1) }),
  }).refine(c => c.uid === c.sub && (hosted
    ? c.firebase.sign_in_provider === 'google.com' : c.firebase.sign_in_provider !== 'anonymous'));

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const end = (status: number) => res.writeHead(status).end();
    const host = hosted?.host ?? '127.0.0.1:' + req.socket.localPort;
    const origin = hosted?.origin ?? 'http://' + host;
    if (req.headers.host !== host || (!hosted && req.socket.remoteAddress !== '127.0.0.1')
      || (req.headers.origin !== undefined && req.headers.origin !== origin)) return end(403);
    const page = hosted && req.url === '/review';
    if (!page && req.url !== '/review/pending' && req.url !== '/review/decision') return end(404);
    const method = req.url === '/review/decision' ? 'POST' : 'GET';
    if (req.method !== method) {
      res.setHeader('Allow', method);
      return end(405);
    }
    if (hosted && method === 'POST' && req.headers.origin !== origin) return end(403);
    if (Number(req.headers['content-length']) > maxBody) return end(413);
    if (method === 'POST' && req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return end(415);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > maxBody) return end(413);
      chunks.push(chunk);
    }
    if (page) {
      if (size) return end(400);
      const { html, policy } = reviewPage(projectId, randomBytes(18).toString('base64url'));
      return res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy,
        'Cross-Origin-Opener-Policy': 'same-origin-allow-popups', 'Referrer-Policy': 'same-origin',
      }).end(html);
    }
    const bearer = /^Bearer ([a-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization ?? '');
    const verified = bearer && await auth.verifyIdToken(bearer[1], true).catch(() => undefined);
    const caller = account.safeParse(verified);
    if (!caller.success) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return end(401);
    }
    const { uid } = caller.data;
    if (method === 'GET') {
      if (size) return end(400);
      const pending = await queue.list(uid);
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ pending }));
    }
    let input: unknown;
    try {
      input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return end(400);
    }
    const parsed = decision.safeParse(input);
    if (!parsed.success) return end(400);
    const accepted = await queue.decide(uid, parsed.data.id, parsed.data.decision);
    return end(accepted ? 204 : 409);
  }

  return (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(503).end();
    });
  };
}
