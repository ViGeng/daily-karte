import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { ServiceError, type Approvals, type Principal, type Review } from './contracts.ts';

function describe(caller: Principal, request: Review) {
  const { action, arguments: args } = request;
  const preview = {
    account: caller.uid, client: caller.clientId, action,
    date: args.date, period: args.period, from: args.from, through: args.through,
    operationId: args.operationId, cardId: args.cardId,
    endTime: args.endTime, durationMinutes: args.durationMinutes, replaced: args.replaced,
    resultMinutes: args.resultMinutes, includesNote: args.note !== undefined || undefined,
  };
  // Keep the host display on one line even for untrusted client identifiers.
  return JSON.stringify(preview).replace(/[^\x20-\x7e]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

// Only the synthetic demo supplies a terminal. No HTTP route or MCP tool can submit a decision.
export function terminalReview(input: Readable, output: Writable, timeoutMs = 30_000): Approvals & { close(): void } {
  const lines = createInterface({ input, terminal: false });
  let closed = false;
  let sequence = 0;
  let pending: ((line?: string) => void) | undefined;
  lines.on('line', line => pending?.(line));
  lines.once('close', () => {
    closed = true;
    pending?.();
  });
  return {
    close: () => lines.close(),
    async consume(caller, request, signal) {
      if (closed || pending || signal?.aborted) throw new ServiceError('DENIED');
      const id = ++sequence;
      const deadline = performance.now() + timeoutMs;
      return new Promise<boolean>((resolve, reject) => {
        const cancel = () => finish();
        const timer = setTimeout(cancel, timeoutMs);
        function finish(line?: string) {
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          pending = undefined;
          if (line === 'allow ' + id && !signal?.aborted && performance.now() < deadline) resolve(true);
          else reject(new ServiceError('DENIED'));
        }
        pending = finish;
        signal?.addEventListener('abort', cancel, { once: true });
        output.write(`Review ${id} requests ${describe(caller, request)}.\n`
          + `Type "allow ${id}" within ${timeoutMs / 1000} seconds. Any other reply denies this request.\n`);
      });
    },
  };
}
