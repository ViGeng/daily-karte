import test from 'node:test';
import assert from 'node:assert/strict';
import { planRecording } from '../dist/recording.js';
import { undoActivity } from '../dist/model.js';

const card = { id: 'walk', name: 'Walk', icon: 'leaf', color: 'sage', duration: 15 };
const empty = { cards: [card], entries: [] };
const now = new Date(2026, 1, 3, 11, 0).getTime();
const fields = { cardId: card.id, date: '2026-02-03', time: '10:30', duration: '20', note: ' Park ' };

test('A quick recording uses the preset and returns a reversible change without mutating state.', () => {
  const first = planRecording(empty, { cardId: card.id }, now);
  assert.equal(first.entry.duration, 15);
  assert.equal(first.entry.end, now);
  const next = planRecording({ ...empty, entries: first.entries }, { cardId: card.id }, now + 15 * 60_000);
  assert.equal(next.merged, true);
  assert.equal(next.entry.duration, 30);
  assert.deepEqual(undoActivity(next.entries, next), first.entries);
  assert.deepEqual(empty.entries, []);
});

test('A manual edit retains its historical card snapshot and identity even if the preset disappears.', () => {
  const original = planRecording(empty, fields, now).entry;
  const state = { cards: [], entries: [original] };
  const change = planRecording(state, { ...fields, original: { ...original }, duration: '', note: ' edited ' }, now + 1);
  assert.deepEqual(change.entry, { ...original, start: null, duration: null, note: 'edited' });
  assert.equal(original.note, 'Park');
  assert.throws(() => planRecording({ ...state, entries: change.entries }, { ...fields, original }, now), /changed/);
  assert.throws(() => planRecording(empty, { ...fields, original }, now), /changed/);
});

test('One-time activities need a name and never create a new preset.', () => {
  const input = { ...fields, cardId: '__once__', oneoffName: '  Picnic  ' };
  const change = planRecording(empty, input, now);
  assert.equal(change.entry.cardId, 'oneoff:Picnic');
  assert.equal(change.entry.name, 'Picnic');
  assert.equal(empty.cards.length, 1);
  assert.throws(() => planRecording(empty, { ...input, oneoffName: ' ' }, now), /name/);
});

test('The Web editor accepts one minute of clock drift and rejects any larger gap.', () => {
  const input = { ...fields, time: '11:01', duration: ' 1440 ' };
  const { entry } = planRecording(empty, input, now);
  assert.equal(entry.end, now + 60_000);
  assert.equal(entry.duration, 1440);
  assert.throws(() => planRecording(empty, input, now - 1), /past or present/);
});

test('An edit that joins neighboring activity can be undone without losing either original.', () => {
  const first = planRecording(empty, fields, now);
  const second = planRecording({ ...empty, entries: first.entries }, { ...fields, time: '11:00', duration: '' }, now);
  const state = { ...empty, entries: second.entries };
  const change = planRecording(state, { ...fields, time: '11:00', duration: '30', original: second.entry }, now);
  assert.equal(change.merged, true);
  assert.equal(change.entry.id, second.entry.id);
  assert.equal(change.entry.duration, 50);
  assert.deepEqual(undoActivity(change.entries, change), second.entries);
});

test('Invalid input cannot change the journal.', () => {
  for (const patch of [{ cardId: 'missing' }, { duration: '2.3' }, { note: 'a'.repeat(501) }, { time: '11:30' }]) {
    assert.throws(() => planRecording(empty, { ...fields, ...patch }, now));
  }
  assert.deepEqual(empty, { cards: [card], entries: [] });
});
