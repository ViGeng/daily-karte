import { createEntry, resolveEndTime, saveActivity } from './model.js';
import { isValidEntry } from './schema.js';

export function parseDuration(text) {
  const value = text.trim();
  if (!value) return null;
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes <= 0 || minutes > 1440) {
    throw new Error('Please enter a whole number from 1 to 1440 minutes, or leave it blank.');
  }
  return minutes;
}

export function checkVersion(original, current) {
  if (original && (!current || Object.keys(original).length !== Object.keys(current).length
    || Object.keys(original).some(key => original[key] !== current[key]))) {
    throw new Error('This item changed on another device. Your input is still here. Please close and reopen the editor to review the latest version.');
  }
}

function selectedCard(cards, input) {
  if (input.cardId === '__once__') {
    const name = input.oneoffName?.trim();
    if (!name) throw new Error('Please enter an activity name.');
    return { id: 'oneoff:' + name, name, icon: 'leaf', color: 'sage' };
  }
  const card = cards.find(item => item.id === input.cardId);
  if (!card) throw new Error('This card no longer exists. Please choose another activity.');
  return card;
}

// The caller commits the returned change to its own account or guest session.
export function planRecording({ cards, entries }, input, now = Date.now()) {
  const { original, date, time } = input;
  const previous = original && entries.find(item => item.id === original.id);
  checkVersion(original, previous);
  const card = previous ? { ...previous, id: previous.cardId } : selectedCard(cards, input);
  const quick = date === undefined && time === undefined && !previous;
  const end = quick ? now : resolveEndTime(date, time, previous?.end);
  if (end > now + 60_000) throw new Error('Please choose a time in the past or present.');
  const entry = createEntry(card, {
    now, end, duration: quick ? undefined : parseDuration(input.duration), note: input.note?.trim(),
  });
  if (previous) Object.assign(entry, { id: previous.id, createdAt: previous.createdAt });
  if (!isValidEntry(entry)) throw new Error('Please check the activity name, time, duration and note.');
  return saveActivity(entries, entry);
}
