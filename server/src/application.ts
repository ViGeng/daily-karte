import { createHash, randomUUID } from 'node:crypto';
import { dateKey, isValidCard } from 'daily-karte';
import { z } from 'zod';
import { scopes, ServiceError, tools } from './contracts.ts';
import type { Approvals, Capture, Journal, Principal, Receipt, Tool, Write } from './contracts.ts';
import { calendarDays, captureSchema, captureDay, dayFor, periodSummary, prepareActivity } from './domain/index.ts';
import type { ChatDrafts } from './policy/drafts.ts';
import { decide, requireAccess } from './policy/index.ts';

const empty = z.strictObject({});
const date = z.strictObject({ date: z.iso.date() });
const today = date.partial();
const report = z.strictObject({
  period: z.enum(['week', 'month']),
  date: z.iso.date().optional().describe('Use a date in the desired period. Omit it for the current period in Berlin.'),
});
export type OperationName = Tool | 'preview_activity';

export type Services = {
  journal: Journal;
  approvals?: Approvals;
  clock?: () => number;
  signal?: AbortSignal;
  beforeReadResponse?: () => Promise<void>;
  tools?: readonly Tool[];
  drafts?: ChatDrafts;
  audit?: (tool: OperationName, result: string, elapsedMs: number, storageMs: number) => void;
};

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function operation<S extends z.ZodObject, R>(
  name: OperationName, inputSchema: S, handle: (services: Services, input: z.output<S>) => Promise<R>,
) {
  const action = name === 'preview_activity' ? 'record_activity' : name;
  return {
    name, action, inputSchema, scope: scopes[action],
    run(services: Services, input: unknown) {
      const parsed = inputSchema.safeParse(input);
      if (!parsed.success) throw new ServiceError('INVALID_INPUT');
      return handle(services, parsed.data);
    },
  };
}

function withReviewCheck(services: Services): Services {
  const { approvals, beforeReadResponse } = services;
  if (!approvals || !beforeReadResponse) return services;
  // Authorization can expire while the owner is deciding, before any journal read begins.
  return { ...services, approvals: {
    async consume(principal, review, signal) {
      if (await approvals.consume(principal, review, signal) !== true) return false;
      await beforeReadResponse();
      return true;
    },
  } };
}

export function createJournalApplication(services: Services, caller: Principal) {
  const { drafts, tools: enabled = tools } = services;
  const context = withReviewCheck(services);
  const registry = [
    ...(drafts ? [operation('preview_activity', captureSchema, (ctx, input) => drafts.preview(ctx, caller, input))] : []),
    operation('list_cards', empty, ctx => listCards(ctx, caller)),
    drafts
      ? operation('record_activity', drafts.submission, (ctx, input) => drafts.submit(ctx, caller, input))
      : operation('record_activity', captureSchema, (ctx, input) => record(ctx, caller, input)),
    operation('get_summary', caller.summaryTodayOnly ? today : date, (ctx, input) => summary(ctx, caller, input.date)),
    operation('get_period_summary', report, (ctx, input) => period(ctx, caller, input)),
  ].filter(item => enabled.includes(item.action));
  const operations = Object.freeze(registry.map(({ name, scope, inputSchema }) => Object.freeze({
    name, scope, inputSchema,
    readOnly: name !== 'record_activity',
    requiresPreview: name === 'record_activity' && !!drafts,
    todayOnly: name === 'get_summary' && !!caller.summaryTodayOnly,
  })));

  async function execute(name: OperationName, input: unknown) {
    const item = registry.find(candidate => candidate.name === name);
    if (!item || context.signal?.aborted) throw new ServiceError('DENIED');
    return audited(context, name, async ctx => {
      const output = await item.run(ctx, input);
      // Drafts revalidate before publishing or committing a preview.
      if (item.action !== 'record_activity') await ctx.beforeReadResponse?.();
      return output;
    });
  }
  return { operations, execute };
}

export type JournalApplication = ReturnType<typeof createJournalApplication>;

export function execute(services: Services, caller: Principal, name: OperationName, input: unknown) {
  return createJournalApplication(services, caller).execute(name, input);
}

async function audited<R>(services: Services, name: OperationName, run: (context: Services) => Promise<R>) {
  const { audit, journal } = services;
  if (!audit) return run(services);
  const start = performance.now();
  let storageMs = 0;
  let result = 'OK';
  async function timed<T>(call: () => Promise<T>) {
    const begin = performance.now();
    try { return await call(); } finally { storageMs += performance.now() - begin; }
  }
  try {
    return await run({ ...services, journal: {
      cards: uid => timed(() => journal.cards(uid)),
      summary: (uid, day) => timed(() => journal.summary(uid, day)),
      record: write => timed(() => journal.record(write)),
    } });
  } catch (error) {
    result = error instanceof ServiceError ? error.code : 'UNAVAILABLE';
    throw error;
  } finally {
    audit(name, result, Math.round(performance.now() - start), Math.round(storageMs));
  }
}

async function listCards({ journal, approvals, signal }: Services, caller: Principal) {
  await requireAccess(caller, { action: 'list_cards', arguments: {} }, approvals, signal);
  const cards = await journal.cards(caller.uid);
  if (cards.length > 400) throw new ServiceError('LIMIT_EXCEEDED');
  return { cards: cards.map(card => {
    if (!isValidCard(card)) throw new ServiceError('UNAVAILABLE');
    return { id: card.id, name: card.name, duration: card.duration };
  }) };
}

async function summary(services: Services, caller: Principal, requested?: string) {
  const { journal, approvals, signal } = services;
  const date = requested ?? dateKey((services.clock ?? Date.now)());
  await requireAccess(caller, { action: 'get_summary', arguments: { date } }, approvals, signal);
  const day = dayFor(date);
  if (caller.summaryTodayOnly && day.date !== dateKey((services.clock ?? Date.now)())) {
    throw new ServiceError('DENIED');
  }
  return journal.summary(caller.uid, day);
}

async function period(services: Services, caller: Principal, args: z.infer<typeof report>) {
  const { journal, approvals, signal } = services;
  const today = dateKey((services.clock ?? Date.now)());
  const date = args.date ?? today;
  const days = calendarDays(args.period, date);
  const range = { period: args.period, from: days[0].date, through: days[days.length - 1].date };
  const weekly = args.period === 'week' && caller.currentWeekOnly;
  if (weekly && (range.from > today || range.through < today)) throw new ServiceError('DENIED');
  const policy = weekly && caller.policy?.get_period_summary !== 'deny'
    ? { ...caller, policy: { ...caller.policy, get_period_summary: 'allow' as const } } : caller;
  await requireAccess(policy, { action: 'get_period_summary', arguments: range }, approvals, signal);
  return periodSummary(journal, caller.uid, args.period, days, signal);
}

async function record(services: Services, caller: Principal, args: Capture) {
  const { journal, approvals, signal } = services;
  const action = 'record_activity';
  if (caller.linkId && decide(caller, action) === 'ask') {
    const draft = await previewAppend(services, caller, args);
    if ('entryId' in draft) return draft;
    await requireAccess(caller, { action, arguments: draft.fields }, approvals, signal);
    return commitAppend(services, caller, draft);
  }
  await requireAccess(caller, { action, arguments: args }, approvals, signal);
  if (signal?.aborted) throw new ServiceError('DENIED');
  const now = (services.clock ?? Date.now)();
  const day = captureDay(args, now);
  // Historical merges would otherwise reveal whether a past day contained a matching entry.
  if (caller.summaryTodayOnly && day.date !== dateKey(now)) throw new ServiceError('DENIED');
  const entryId = randomUUID();
  let preview: { versions: string; replaced: number; resultMinutes: number | null } | undefined;
  let approved: string | undefined;
  const write: Write = {
    uid: caller.uid,
    linkId: caller.linkId,
    operationId: args.operationId,
    fingerprint: JSON.stringify([caller.clientId, args]),
    cardId: args.cardId,
    day,
    prepare(card, entries) {
      if (signal?.aborted) throw new ServiceError('DENIED');
      const change = prepareActivity(args, card, entries, now, entryId);
      if (change.before.length) {
        const versions = digest([card, change.before]);
        if (approved !== undefined && approved !== versions) throw new ServiceError('CONFLICT');
        if (approved === undefined) {
          preview = { versions, replaced: change.before.length, resultMinutes: change.entry.duration };
          throw new ServiceError('APPROVAL_REQUIRED');
        }
      } else if (approved !== undefined) throw new ServiceError('CONFLICT');
      return change;
    },
  };
  try {
    return await journal.record(write);
  } catch (error) {
    if (!(error instanceof ServiceError && error.code === 'APPROVAL_REQUIRED')) throw error;
    // The first transaction has ended. A human decision must never hold database locks.
    if (!preview) throw error;
    await requireAccess(caller, {
      action: 'merge_activity',
      arguments: { ...args, endTime: args.endTime ?? new Date(now).toISOString(), ...preview },
    }, approvals, signal);
    approved = preview.versions;
    return journal.record(write);
  }
}

export type AppendDraft = {
  fields: { cardName: string; cardId: string; endTime: string; durationMinutes: number | null; note: string };
  uid: string;
  clientId: string;
  linkId: string;
  args: Capture;
  now: number;
  entryIdForCommit: string;
  version: string;
};

function ensureReviewer(caller: Principal, services: Services) {
  if ((services.tools && !services.tools.includes('record_activity'))
    || !caller.linkId || decide(caller, 'record_activity') !== 'ask' || services.signal?.aborted) {
    throw new ServiceError('DENIED');
  }
  return caller.linkId;
}

// A saved receipt bypasses preparation. A new append stops the transaction before any write.
export async function previewAppend(services: Services, caller: Principal, input: unknown): Promise<AppendDraft | Receipt> {
  const linkId = ensureReviewer(caller, services);
  const parsed = captureSchema.safeParse(input);
  if (!parsed.success) throw new ServiceError('INVALID_INPUT');
  const args = parsed.data;
  const now = (services.clock ?? Date.now)();
  const day = captureDay(args, now);
  if (day.date !== dateKey(now)) throw new ServiceError('DENIED');
  const entryIdForCommit = randomUUID();
  const { uid, clientId } = caller;
  let draft: AppendDraft | undefined;
  try {
    return await services.journal.record({
      uid, linkId, day, operationId: args.operationId, cardId: args.cardId,
      fingerprint: JSON.stringify([clientId, args]),
      prepare(card, entries) {
        const { entry, before } = prepareActivity(args, card, entries, now, entryIdForCommit, 'append');
        if (before.length) throw new ServiceError('DENIED');
        draft = {
          uid, clientId, linkId, args, now, entryIdForCommit, version: digest([card, entry]),
          fields: {
            cardName: entry.name, cardId: entry.cardId, endTime: new Date(entry.end).toISOString(),
            durationMinutes: entry.duration, note: entry.note,
          },
        };
        throw new ServiceError('APPROVAL_REQUIRED');
      },
    });
  } catch (error) {
    if (error instanceof ServiceError && error.code === 'APPROVAL_REQUIRED' && draft) return draft;
    throw error;
  }
}

// The journal rechecks the account link and recomputes the exact entry inside the final transaction.
export async function commitAppend(services: Services, caller: Principal, draft: AppendDraft): Promise<Receipt> {
  const { uid, clientId, linkId, now, args, entryIdForCommit, version } = draft;
  if (ensureReviewer(caller, services) !== linkId || caller.uid !== uid || caller.clientId !== clientId) {
    throw new ServiceError('DENIED');
  }
  const day = captureDay(args, now);
  return services.journal.record({
    uid, linkId, day, operationId: args.operationId, cardId: args.cardId,
    fingerprint: JSON.stringify([clientId, args]),
    prepare(card, entries) {
      if (services.signal?.aborted || day.date !== dateKey((services.clock ?? Date.now)())) {
        throw new ServiceError('DENIED');
      }
      const change = prepareActivity(args, card, entries, now, entryIdForCommit, 'append');
      if (change.before.length || digest([card, change.entry]) !== version) throw new ServiceError('CONFLICT');
      return change;
    },
  });
}
