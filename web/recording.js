import { createId, planActivity, prepareEntry, resolveEndTime, saveActivity } from './model.js';
import { parseDurationInput } from './schema.js';

export function parseDuration(text) {
  const minutes = parseDurationInput(text);
  if (minutes === undefined) {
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
  const target = previous ? { previous } : { card: selectedCard(cards, input), id: createId() };
  const quick = date === undefined && time === undefined && !previous;
  const end = quick ? now : resolveEndTime(date, time, previous?.end);
  const fields = { now, end, duration: quick ? undefined : parseDuration(input.duration), note: input.note?.trim() };
  const prepared = prepareEntry(target, fields, 60_000);
  if (prepared.error === 'INVALID_TIME') throw new Error('Please choose a time in the past or present.');
  if (prepared.error) throw new Error('Please check the activity name, time, duration and note.');
  if (previous) return saveActivity(entries, prepared.entry);
  const change = planActivity(entries, prepared.entry, 'merge');
  if (change.error) throw new Error('This activity could not be saved. Please try again.');
  return change;
}
