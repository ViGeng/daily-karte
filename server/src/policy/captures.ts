import { randomUUID } from 'node:crypto';
import { ServiceError, type Approvals, type Principal, type Review } from '../contracts.ts';
import { decide } from './index.ts';
import { range, type PendingReport } from './reports.ts';

type Slot = { request: PendingReport; finish: (allow: boolean) => void };

// The monthly review can authorize only the request that is waiting for it.
export class HostedApprovals implements Approvals {
  readonly #slots = new Map<string, Slot>();
  readonly #timeoutMs: number;

  constructor(timeoutMs = 55_000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
      throw new RangeError('The approval timeout is invalid.');
    }
    this.#timeoutMs = timeoutMs;
  }

  #active(uid: string) {
    const slot = this.#slots.get(uid);
    if (!slot || slot.request.expiresAt > Date.now()) return slot;
    slot.finish(false);
  }

  async list(uid: string): Promise<PendingReport[]> {
    const slot = this.#active(uid);
    return slot ? [structuredClone(slot.request)] : [];
  }

  async decide(uid: string, id: string, decision: 'allow' | 'deny') {
    const slot = this.#active(uid);
    if (!slot || slot.request.id !== id || !['allow', 'deny'].includes(decision)) return false;
    slot.finish(decision === 'allow');
    return true;
  }

  async consume(caller: Principal, input: Review, signal?: AbortSignal) {
    const { uid, clientId } = caller;
    if (signal?.aborted || this.#active(uid) || decide(caller, input.action) !== 'ask') {
      throw new ServiceError('DENIED');
    }
    if (input.action !== 'get_period_summary') throw new ServiceError('DENIED');
    const period = range.parse(input.arguments);
    if (period.period !== 'month') throw new ServiceError('DENIED');
    const request = { id: randomUUID(), clientId, expiresAt: Date.now() + this.#timeoutMs, ...period };
    const allowed = await new Promise<boolean>(resolve => {
      const cancel = () => finish(false);
      const finish = (allow: boolean) => {
        this.#slots.delete(uid);
        signal?.removeEventListener('abort', cancel);
        clearTimeout(timer);
        resolve(allow);
      };
      const timer = setTimeout(cancel, this.#timeoutMs);
      this.#slots.set(uid, { request, finish });
      signal?.addEventListener('abort', cancel, { once: true });
    });
    if (!allowed || signal?.aborted || Date.now() >= request.expiresAt) throw new ServiceError('DENIED');
    return true;
  }
}
