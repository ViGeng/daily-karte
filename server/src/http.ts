import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { ServiceError, type Identity, type Tool } from './contracts.ts';
import { createTools } from './mcp.ts';
import type { Services } from './application.ts';
import type { Resource } from './access/resource.ts';

const maxBody = 32 * 1024;
type Options = Services & {
  tools?: readonly Tool[];
  takeRequest?: (uid: string) => Promise<boolean>;
  staging?: { origin: string; proxyHost?: string; tools: readonly Tool[] };
} & (
  | { identity: Identity; resource?: never }
  | { resource: Resource; identity?: never }
);

async function handle(req: IncomingMessage, res: ServerResponse, options: Options) {
  function reject(status: number) {
    res.writeHead(status).end();
  }
  res.setHeader('Cache-Control', 'no-store');
  const host = req.headers.host;
  const port = req.socket.localPort;
  const expected = options.staging ? new URL(options.staging.origin) : undefined;
  if (!host) return reject(403);
  const allowed = expected
    ? host === expected.host || host === options.staging?.proxyHost
    : host === '127.0.0.1:' + port || host === 'localhost:' + port;
  if (!allowed) return reject(403);
  // The host and origin come from fixed configuration. Proxy headers cannot select another tenant.
  const base = expected?.origin ?? 'http://' + host;
  if (req.headers.origin !== undefined && req.headers.origin !== base) return reject(403);
  if (req.url === '/health' && req.method === 'GET') return res.writeHead(204).end();
  if (options.resource && req.method === 'GET' && req.url === options.resource.metadataPath) {
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(options.resource.metadata));
  }
  if (req.url !== '/mcp') return reject(404);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return reject(405);
  }
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return reject(415);
  }
  if (Number(req.headers['content-length']) > maxBody) return reject(413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) return reject(413);
    chunks.push(chunk);
  }
  const headers = new Headers();
  // Only protocol headers reach the SDK. It never needs the caller's authorization header.
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string' && (name === 'accept' || name === 'content-type' || name.startsWith('mcp-'))) {
      headers.set(name, value);
    }
  }
  const request = new Request(base + '/mcp', { method: 'POST', headers, body: Buffer.concat(chunks) });
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const identity = options.resource ? options.resource.identity : options.identity;
  const caller = await identity.verify(req.headers.authorization);
  if (res.destroyed) return;
  if (options.takeRequest && !await options.takeRequest(caller.uid)) {
    res.setHeader('Retry-After', String(60 - Math.floor(Date.now() / 1000) % 60));
    return reject(429);
  }
  const { journal, approvals, clock } = options;
  const services: Services = {
    journal, clock, approvals, signal: controller.signal,
    reviewUrl: options.reviewUrl, audit: options.audit, drafts: options.drafts,
  };
  if (approvals && options.resource) {
    // Both human review and a multi-day read can outlive the account link.
    const revalidate = async () => {
      const current = await identity.verify(req.headers.authorization);
      if (!isDeepStrictEqual(current, caller)) throw new ServiceError('DENIED');
    };
    services.beforeReadResponse = revalidate;
    services.approvals = {
      async consume(principal, review, signal) {
        if (await approvals.consume(principal, review, signal) !== true) return false;
        await revalidate();
        return true;
      },
    };
  }
  const enabled = options.staging?.tools ?? options.tools;
  const handler = createMcpHandler(() => createTools(services, caller, options.resource?.insufficientScope, enabled), {
    maxRequestBodySize: maxBody,
  });
  const result = await handler.fetch(request);
  const output = Buffer.from(await result.arrayBuffer());
  result.headers.forEach((value, name) => res.setHeader(name, value));
  res.writeHead(result.status).end(output);
}

// The default transport accepts only loopback hosts. Staging pins its deployed origin.
export function createHttpHandler(options: Options) {
  return (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res, options).catch(error => {
      if (res.headersSent) return res.destroy();
      if (error instanceof ServiceError && error.code === 'UNAUTHENTICATED') {
        res.setHeader('WWW-Authenticate', options.resource?.challenge ?? 'Bearer');
        res.writeHead(401).end();
      } else if (error instanceof ServiceError && error.code === 'DENIED') {
        res.writeHead(403).end();
      } else {
        res.writeHead(503).end();
      }
    });
  };
}

export function createHttpServer(options: Options) {
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, createHttpHandler(options));
}
