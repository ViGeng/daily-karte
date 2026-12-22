import { isDeepStrictEqual } from 'node:util';
import {
  createEntry, dateKey, isValidCard, isValidEntry, isValidState,
  listEntriesForDay, saveActivity, summarizeDay, weekStart,
} from 'daily-karte';
import type { Card, Entry } from 'daily-karte';
import { z } from 'zod';
import { dailyEntryLimit, ServiceError } from '../contracts.ts';
import type { Capture, Change, Day, Journal } from '../contracts.ts';

const idPattern = /^(?!__.*__$)[A-Za-z0-9_-]{1,128}$/;
export const identifier = z.string().regex(idPattern);
const calendarDate = z.iso.date();
export const captureSchema = z.strictObject({
  operationId: identifier.describe('Use one new ID per capture. Reuse it only for identical retries.'),
  cardId: identifier.describe('Choose an existing identifier from list_cards.'),
  endTime: z.union([
    z.iso.datetime({ offset: true }),
    z.iso.datetime({ offset: true, precision: -1 }),
  ]).optional().describe('Supply a local timestamp with the correct offset or omit it for now.'),
  durationMinutes: z.int().min(1).max(1440).nullable().optional()
    .describe('Omit for the card default. Use null for an event without a duration.'),
  note: z.string().max(500).optional(),
});

export function dayFor(date: string): Day {
  if (!calendarDate.safeParse(date).success) throw new ServiceError('INVALID_INPUT');
  const midnight = new Date(`${date}T00:00:00`);
  if (dateKey(midnight) !== date) throw new ServiceError('INVALID_INPUT');
  const from = midnight.getTime();
  const until = midnight.setHours(24, 0, 0, 0);
  return { date, from, until };
}

export function calendarDays(period: 'week' | 'month', date: string): Day[] {
  if (period !== 'week' && period !== 'month') throw new ServiceError('INVALID_INPUT');
  dayFor(date);
  const month = date.slice(0, 8);
  const first = period === 'week' ? weekStart(date) : month + '01';
  const days = [dayFor(first)];
  const limit = period === 'week' ? 7 : 31;
  for (let i = 1; i < limit; i++) {
    // The next local midnight can be 23 or 25 hours away.
    const next = dateKey(days[i - 1].until);
    if (period === 'month' && !next.startsWith(month)) break;
    days.push(dayFor(next));
  }
  return days;
}

export async function periodSummary(
  journal: Pick<Journal, 'summary'>, uid: string, period: 'week' | 'month', days: Day[], signal?: AbortSignal,
) {
  const calendar = calendarDays(period, days[0]?.date);
  if (!isDeepStrictEqual(calendar, days)) throw new ServiceError('INVALID_INPUT');
  const rows: { date: string; count: number; totalMinutes: number }[] = [];
  let count = 0;
  let totalMinutes = 0;
  for (let i = 0; i < calendar.length; i += 2) {
    const batch = await Promise.all(calendar.slice(i, i + 2).map(async day => {
      if (signal?.aborted) throw new ServiceError('DENIED');
      const { count, totalMinutes } = await journal.summary(uid, day);
      return { date: day.date, count, totalMinutes };
    }));
    if (signal?.aborted) throw new ServiceError('DENIED');
    for (const row of batch) {
      count += row.count;
      totalMinutes += row.totalMinutes;
      rows.push(row);
    }
  }
  return { period, from: rows[0].date, through: rows[rows.length - 1].date, count, totalMinutes, days: rows };
}

function resolveCapture(input: Capture, now: number) {
  if (!captureSchema.safeParse(input).success || !Number.isSafeInteger(now)
      || !Number.isFinite(new Date(now).getTime())) {
    throw new ServiceError('INVALID_INPUT');
  }
  const { endTime } = input;
  const end = endTime === undefined ? now : Date.parse(endTime);
  if (!Number.isFinite(end) || end > now) throw new ServiceError('INVALID_INPUT');
  if (endTime !== undefined) {
    // Date.parse truncates fractions, so a later instant can fall in the same millisecond.
    if (end === now && /\.[0-9]{3}0*[1-9]/.test(endTime)) throw new ServiceError('INVALID_INPUT');

    // Round-trip the wall clock so both occurrences of a repeated hour remain valid.
    const [date, time] = endTime.split('T');
    const [hour, minute, second = 0] = time.split(/[.Z+-]/, 1)[0].split(':').map(Number);
    const local = new Date(end);
    if (dateKey(local) !== date || local.getHours() !== hour
        || local.getMinutes() !== minute || local.getSeconds() !== second) {
      throw new ServiceError('INVALID_INPUT');
    }
  }
  return { end, day: dayFor(dateKey(end)) };
}

export function captureDay(input: Capture, now: number): Day {
  return resolveCapture(input, now).day;
}

function validateEntries(entries: Entry[]) {
  if (!isValidState({ cards: [], entries }) || entries.some(entry => !idPattern.test(entry.cardId))) {
    throw new ServiceError('INVALID_INPUT');
  }
}

export function prepareActivity(
  input: Capture, card: Card, entries: Entry[], now: number, entryId: string,
  mode: 'merge' | 'append' = 'merge',
): Change {
  const { end, day } = resolveCapture(input, now);
  if (card == null) throw new ServiceError('NOT_FOUND');
  if (!isValidCard(card)) throw new ServiceError('INVALID_INPUT');
  if (card.id !== input.cardId) throw new ServiceError('NOT_FOUND');
  validateEntries(entries);
  // The core treats a matching ID as an edit. Only the journal can recognize a replay.
  if (entries.some(entry => entry.id === entryId)) throw new ServiceError('CONFLICT');
  const incoming = createEntry(card, {
    now, end, duration: input.durationMinutes, note: input.note,
  });
  incoming.id = entryId;
  if (!isValidEntry(incoming)) throw new ServiceError('INVALID_INPUT');

  const today = listEntriesForDay(entries, day.date);
  if (mode === 'append') {
    // The journal can append adjacent intervals, but it cannot replace an existing entry.
    const { start } = incoming;
    if (start !== null && today.some(row => row.cardId === incoming.cardId && row.start !== null
      && row.start < incoming.end && start < row.end)) throw new ServiceError('ACTIVITY_OVERLAP');
    return { entry: incoming, before: [] };
  }
  const { entry, before } = saveActivity(today, incoming);
  return { entry, before };
}

export function summaryFor(day: Day, entries: Entry[]): { count: number; totalMinutes: number } {
  const { from, until } = dayFor(day?.date);
  if (day.from !== from || day.until !== until) throw new ServiceError('INVALID_INPUT');
  validateEntries(entries);
  const { count, totalMinutes } = summarizeDay(entries, day.date);
  if (count > dailyEntryLimit) throw new ServiceError('LIMIT_EXCEEDED');
  return { count, totalMinutes };
}
