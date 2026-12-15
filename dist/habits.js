import { dateKey, shiftDay } from './model.js';

// A check is a view of existing records, never a second activity or a saved flag.
export function habitRows({ cards, entries }, selectedIds, days) {
  const rows = new Map();
  for (const card of cards) {
    if (selectedIds.has(card.id)) rows.set(card.id, { card, done: new Set() });
  }
  if (!rows.size) return [];

  // Use local midnights, not 7 × 24 hours: the week may include a clock change.
  const start = new Date(`${days[0].day}T00:00:00`).getTime();
  const end = new Date(`${shiftDay(days.at(-1).day, 1)}T00:00:00`).getTime();
  for (const entry of entries) {
    if (entry.end >= start && entry.end < end) rows.get(entry.cardId)?.done.add(dateKey(entry.end));
  }
  return [...rows.values()];
}
