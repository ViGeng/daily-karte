import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Timestamp, type DocumentReference, type Firestore } from '@google-cloud/firestore';
import { z } from 'zod';
import { ServiceError, type Approvals, type Principal, type Review } from '../contracts.ts';
import { calendarDays, identifier } from '../domain/index.ts';
import { decide as policy } from './index.ts';

export const range = z.strictObject({
  period: z.enum(['week', 'month']), from: z.iso.date(), through: z.iso.date(),
}).refine(({ period, from, through }) => {
  const days = calendarDays(period, from);
  return days[0].date === from && days.at(-1)?.date === through;
});
const client = z.string().regex(/^[\x21-\x7e]{1,2048}$/);
const stored = z.strictObject({
  id: z.uuidv4(), clientId: client, ...range.shape,
  expiresAt: z.instanceof(Timestamp).transform(value => value.toMillis()),
  state: z.enum(['pending', 'allow', 'deny']),
});
export type PendingReport = Omit<z.infer<typeof stored>, 'state'>;

function failure(error: unknown): never {
  if (error instanceof ServiceError) throw error;
  throw new ServiceError('UNAVAILABLE');
}

function pending(data: unknown, now: number): PendingReport | undefined {
  const row = stored.safeParse(data);
  if (!row.success || row.data.state !== 'pending' || !(row.data.expiresAt > now)) return;
  const { id, clientId, period, from, through, expiresAt } = row.data;
  if (!range.safeParse({ period, from, through }).success) return;
  return { id, clientId, period, from, through, expiresAt };
}

async function wait(ref: DocumentReference, id: string, remaining: number, signal?: AbortSignal) {
  if (signal?.aborted || remaining <= 0) return false;
  return new Promise<boolean>(resolve => {
    const cancel = () => finish(false);
    const stop = ref.onSnapshot(snapshot => {
      if (snapshot.get('id') !== id) return cancel();
      const state = snapshot.get('state');
      if (state !== 'pending') finish(state === 'allow');
    }, cancel);
    const timer = setTimeout(cancel, remaining);
    signal?.addEventListener('abort', cancel, { once: true });
    function finish(allowed: boolean) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      stop();
      resolve(allowed);
    }
  });
}

export class FirestoreReportApprovals implements Approvals {
  readonly #db: Firestore;
  readonly #now: () => number;
  readonly #timeoutMs: number;

  constructor(db: Firestore, { timeoutMs = 60_000, now = Date.now }: { timeoutMs?: number; now?: () => number } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
      throw new RangeError('A report review must expire within five minutes.');
    }
    this.#db = db;
    this.#now = now;
    this.#timeoutMs = timeoutMs;
  }

  #ref(uid: string) {
    if (!identifier.safeParse(uid).success) throw new ServiceError('DENIED');
    return this.#db.collection('mcpReportReviews').doc(uid);
  }

  async list(uid: string): Promise<PendingReport[]> {
    const snapshot = await this.#ref(uid).get().catch(failure);
    const request = pending(snapshot.data(), this.#now());
    return request ? [request] : [];
  }

  async decide(uid: string, id: string, decision: 'allow' | 'deny'): Promise<boolean> {
    if (decision !== 'allow' && decision !== 'deny') return false;
    const ref = this.#ref(uid);
    return this.#db.runTransaction(async tx => {
      const request = pending((await tx.get(ref)).data(), this.#now());
      if (!request || request.id !== id) return false;
      tx.update(ref, { state: decision });
      return true;
    }).catch(failure);
  }

  async consume(caller: Principal, request: Review, signal?: AbortSignal): Promise<boolean> {
    const parsed = range.safeParse(request.arguments);
    if (signal?.aborted || request.action !== 'get_period_summary' || !parsed.success
        || !client.safeParse(caller.clientId).success || policy(caller, request.action) !== 'ask') {
      throw new ServiceError('DENIED');
    }
    const ref = this.#ref(caller.uid);
    const expiresAt = this.#now() + this.#timeoutMs;
    const report = { id: randomUUID(), clientId: caller.clientId, expiresAt, ...parsed.data };
    // A single slot prevents two clients from replacing each other's live prompts.
    await this.#db.runTransaction(async tx => {
      const current = await tx.get(ref);
      const now = this.#now();
      if (signal?.aborted || !(expiresAt > now)) throw new ServiceError('DENIED');
      if (current.exists) {
        const expiry = current.get('expiresAt');
        if (!(expiry instanceof Timestamp) || expiry.toMillis() > now) throw new ServiceError('DENIED');
      }
      tx.set(ref, { ...report, expiresAt: Timestamp.fromMillis(expiresAt), state: 'pending' });
    }).catch(failure);

    const allowed = await wait(ref, report.id, expiresAt - this.#now(), signal).catch(() => false);
    // Expiry may have freed the slot for a new prompt before this listener stopped.
    const consumed = await this.#db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      if (snapshot.get('id') !== report.id) return false;
      tx.delete(ref);
      const row = stored.safeParse(snapshot.data());
      return allowed && row.success && isDeepStrictEqual(row.data, { ...report, state: 'allow' });
    }).catch(failure);
    if (!consumed || signal?.aborted || !(expiresAt > this.#now())) throw new ServiceError('DENIED');
    return true;
  }
}
