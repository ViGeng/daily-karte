import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dateKey } from 'daily-karte';
import { z } from 'zod';
import { commitAppend, previewAppend, type AppendDraft, type Services } from '../application.ts';
import { ServiceError, type Principal } from '../contracts.ts';
import { identifier } from '../domain/index.ts';
import { decide, MissingScope } from './index.ts';

const submission = z.strictObject({
  cardName: z.string().min(1).max(32),
  endTime: z.iso.datetime({ offset: true }).describe('Copy the exact Berlin timestamp, including the offset.'),
  durationMinutes: z.int().min(1).max(1440).nullable(),
  note: z.string().max(500),
  cardId: identifier,
  previewId: z.uuidv4(),
});

function berlinTime(iso: string) {
  const end = new Date(iso);
  const ahead = -end.getTimezoneOffset();
  const local = new Date(end.getTime() + ahead * 60_000).toISOString().slice(0, -1);
  const two = (n: number) => String(Math.abs(n)).padStart(2, '0');
  return local + (ahead < 0 ? '-' : '+') + two(Math.trunc(ahead / 60)) + ':' + two(ahead % 60);
}

type Slot = {
  draft: AppendDraft;
  submission: z.infer<typeof submission>;
  expiresAt: number;
  cleanup: NodeJS.Timeout;
  saving: boolean;
};

function check(caller: Principal) {
  if (decide(caller, 'record_activity') === 'ask' && caller.linkId) return;
  if (caller.policy?.record_activity !== 'deny' && !caller.scopes.includes('activities:write')) {
    throw new MissingScope('record_activity');
  }
  throw new ServiceError('DENIED');
}

// The host controls the human confirmation. The server enforces the identity, exact preview and retry contract.
export class ChatDrafts {
  readonly submission = submission;
  readonly #slots = new Map<string, Slot>();

  async preview(services: Services, caller: Principal, input: unknown) {
    check(caller);
    const draft = await previewAppend(services, caller, input);
    await services.beforeReadResponse?.();
    if ('entryId' in draft) return { status: 'saved' as const, ...draft };
    if (services.signal?.aborted) throw new ServiceError('DENIED');
    const previous = this.#slots.get(caller.uid);
    if (previous?.saving) throw new ServiceError('CONFLICT');
    const preview = { ...draft.fields, endTime: berlinTime(draft.fields.endTime), previewId: randomUUID() };
    const ttl = 180_000;
    const expiresAt = (services.clock ?? Date.now)() + ttl;
    if (previous) clearTimeout(previous.cleanup);
    const uid = caller.uid;
    const cleanup = setTimeout(() => this.#slots.delete(uid), ttl).unref();
    this.#slots.set(uid, { draft, submission: preview, expiresAt, cleanup, saving: false });
    return { status: 'preview' as const, preview: { ...preview }, expiresAt: new Date(expiresAt).toISOString() };
  }

  async submit(services: Services, caller: Principal, input: unknown) {
    check(caller);
    const parsed = submission.safeParse(input);
    if (!parsed.success) throw new ServiceError('INVALID_INPUT');
    const slot = this.#slots.get(caller.uid);
    const now = services.clock ?? Date.now;
    if (!slot || slot.expiresAt <= now() || slot.submission.previewId !== parsed.data.previewId) {
      throw new ServiceError('PREVIEW_REQUIRED');
    }
    if (!isDeepStrictEqual(slot.submission, parsed.data) || slot.saving) throw new ServiceError('CONFLICT');
    if (slot.draft.clientId !== caller.clientId || slot.draft.linkId !== caller.linkId) throw new ServiceError('DENIED');
    slot.saving = true;
    try {
      await services.beforeReadResponse?.();
      if (slot.expiresAt <= now() || dateKey(now()) !== dateKey(slot.draft.now)) {
        throw new ServiceError('PREVIEW_REQUIRED');
      }
      const result = await commitAppend(services, caller, slot.draft);
      return { status: 'saved' as const, ...result };
    } finally {
      // A retry can recover the same Firestore receipt without creating another entry.
      slot.saving = false;
    }
  }
}
