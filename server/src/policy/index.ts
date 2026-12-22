import { isDeepStrictEqual } from 'node:util';
import { scopes, ServiceError } from '../contracts.ts';
import type { Action, Approvals, Decision, Principal, Review } from '../contracts.ts';

export class MissingScope extends ServiceError {
  readonly action: Action;
  constructor(action: Action) {
    super('DENIED');
    this.action = action;
  }
}

export function decide(caller: Principal, action: Action): Decision {
  if (
    typeof caller?.uid !== 'string' || !caller.uid.trim() ||
    typeof caller.clientId !== 'string' || !caller.clientId.trim() ||
    typeof action !== 'string' || !Object.hasOwn(scopes, action) ||
    !Array.isArray(caller.scopes) || !caller.scopes.includes(scopes[action])
  ) return 'deny';

  const policy = caller.policy?.[action];
  if (policy !== undefined && policy !== 'allow' && policy !== 'ask') return 'deny';
  if (action === 'merge_activity') return 'ask';
  if (action === 'get_period_summary') {
    const daily = caller.policy?.get_summary;
    if (daily !== undefined && daily !== 'allow' && daily !== 'ask') return 'deny';
    return daily === 'ask' ? 'ask' : policy ?? 'ask';
  }
  return policy ?? 'allow';
}

export async function requireAccess(caller: Principal, request: Review, approvals?: Approvals, signal?: AbortSignal) {
  const decision = decide(caller, request.action);
  if (signal?.aborted) throw new ServiceError('DENIED');
  if (decision === 'deny') {
    if (Object.hasOwn(scopes, request.action) && Array.isArray(caller?.scopes)
        && !caller.scopes.includes(scopes[request.action]) && caller.policy?.[request.action] !== 'deny') {
      throw new MissingScope(request.action);
    }
    throw new ServiceError('DENIED');
  }
  if (decision === 'allow') return;
  if (typeof approvals?.consume !== 'function' || await approvals.consume(caller, request, signal) !== true) {
    throw new ServiceError('APPROVAL_REQUIRED');
  }
  if (signal?.aborted || decide(caller, request.action) === 'deny') throw new ServiceError('DENIED');
}

type Grant = Review & { uid: string; clientId: string; expiresAt: number };

// This approver simulates a trusted decision in one process. Only the host can grant access.
export class MemoryApprovals implements Approvals {
  #grants: Grant[] = [];
  readonly #clock: () => number;

  constructor(clock: () => number = Date.now) {
    this.#clock = clock;
  }

  grant(caller: Principal, request: Review, ttlMs: number): void {
    const now = this.#clock();
    this.#remove(caller, request, now);
    const expiresAt = now + ttlMs;
    if (decide(caller, request.action) !== 'ask' || ttlMs <= 0 || !Number.isFinite(expiresAt)) return;

    // The host includes reviewed versions in merge arguments. Later mutations must not change consent.
    this.#grants.push({
      uid: caller.uid,
      clientId: caller.clientId,
      action: request.action,
      arguments: structuredClone(request.arguments),
      expiresAt,
    });
  }

  revoke(caller: Principal, request: Review): void {
    this.#remove(caller, request, this.#clock());
  }

  consume(caller: Principal, request: Review): boolean {
    return this.#remove(caller, request, this.#clock());
  }

  #remove(caller: Principal, request: Review, now: number): boolean {
    this.#grants = this.#grants.filter(grant => grant.expiresAt > now);
    const index = this.#grants.findIndex(grant =>
      grant.uid === caller.uid && grant.clientId === caller.clientId &&
      grant.action === request.action && isDeepStrictEqual(grant.arguments, request.arguments)
    );
    if (index < 0) return false;
    this.#grants.splice(index, 1);
    return true;
  }
}
