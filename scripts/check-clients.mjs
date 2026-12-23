import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { planRecording } from '../dist/recording.js';
import { summarizeDay } from '../dist/model.js';
import { todayPresentation } from '../raycast/src/lib/presentation.ts';
import { prepareRecording } from '../raycast/src/lib/forms.ts';
import { createJournalApplication } from '../server/src/application.ts';
import { ChatDrafts } from '../server/src/policy/drafts.ts';
import { MemoryJournal } from '../server/src/store/index.ts';
import { dayFor } from '../server/src/domain/index.ts';

const build = JSON.parse(await readFile(new URL('../dist/core-release.json', import.meta.url), 'utf8'));
for (const directory of ['web', 'raycast', 'server']) {
  const load = createRequire(new URL('../' + directory + '/package.json', import.meta.url));
  assert.equal(load('daily-karte/package.json').version, build.version, directory + ' must use the same domain package.');
  assert.equal(typeof load('daily-karte/model').prepareEntry, 'function');
  assert.equal(typeof load('daily-karte/schema').parseDurationInput, 'function');
}

const card = { id: 'walk', name: 'Walk', icon: 'leaf', color: 'sage', duration: 15 };
const owner = {
  uid: 'demo', clientId: 'client', linkId: 'linked', scopes: ['activities:write', 'summary:read'],
  summaryTodayOnly: true, policy: { record_activity: 'ask', merge_activity: 'deny' },
};
const date = '2026-03-29';
const now = Date.parse(date + 'T12:00:00+02:00');
const endTime = date + 'T11:30:00+02:00';
const end = new Date(endTime);
const note = 'Across the park';
const journal = new MemoryJournal({ demo: { cards: [card], entries: [] } });
const app = createJournalApplication({ journal, drafts: new ChatDrafts(), clock: () => now }, owner);
const state = { cards: [card], entries: [] };
const raycastEntries = [];
const form = { date, time: '11:30', cardId: card.id, note };
const account = { uid: owner.uid, projectId: 'demo', card };
const { saveActivity } = createRequire(new URL('../raycast/package.json', import.meta.url))('daily-karte/model');

function fields(entry) {
  const copy = { ...entry };
  delete copy.id;
  return copy;
}

for (const duration of ['15', '']) {
  const web = planRecording(state, { ...form, duration }, now);
  const raycast = prepareRecording(account, { duration, end, note }, undefined, now);
  assert.deepEqual(fields(web.entry), fields(raycast.entry));
  const args = { operationId: duration ? 'timed' : 'event', cardId: card.id,
    durationMinutes: duration ? Number(duration) : null, note, endTime };
  const draft = await app.execute('preview_activity', args);
  assert.equal(draft.status, 'preview');
  const entries = () => journal.entries(owner.uid, dayFor(date));
  assert.equal((await entries()).length, state.entries.length);
  const receipt = await app.execute('record_activity', draft.preview);
  assert.equal(receipt.status, 'saved');
  assert.deepEqual(await app.execute('record_activity', draft.preview), receipt);
  assert.deepEqual(fields((await entries()).find(row => row.id === receipt.entryId)), fields(web.entry));
  state.entries = web.entries;
  raycastEntries.push(raycast.entry);
  const webDay = summarizeDay(state.entries, date);
  assert.deepEqual(todayPresentation(raycastEntries, date).summary, webDay);
  const { count, totalMinutes } = webDay;
  assert.deepEqual(await app.execute('get_summary', {}), { count, totalMinutes });
}

assert.throws(() => planRecording(state, { ...form, duration: '0' }, now));
assert.throws(() => prepareRecording(account, { duration: '0', end, note }, undefined, now));
await assert.rejects(app.execute('preview_activity', {
  operationId: 'invalid', cardId: card.id, durationMinutes: 0, endTime,
}), { code: 'INVALID_INPUT' });
await assert.rejects(app.execute('preview_activity', {
  operationId: 'overlap', cardId: card.id, durationMinutes: 10, endTime,
}), { code: 'ACTIVITY_OVERLAP' });
assert.equal((await journal.entries(owner.uid, dayFor(date))).length, 2);

// One-time Web activities remain visible when the journal appends a different, saved preset.
const oneTime = planRecording({ cards: [card], entries: [] }, {
  ...form, cardId: '__once__', oneoffName: 'Picnic', duration: '20',
}, now);
const mixedJournal = new MemoryJournal({ demo: { cards: [card], entries: oneTime.entries } });
const mixed = createJournalApplication({ journal: mixedJournal, drafts: new ChatDrafts(), clock: () => now }, owner);
assert.deepEqual(await mixed.execute('get_summary', {}), { count: 1, totalMinutes: 20 });
const preview = await mixed.execute('preview_activity', { operationId: 'after_picnic', cardId: card.id });
const receipt = await mixed.execute('record_activity', preview.preview);
assert.equal(receipt.status, 'saved');
assert.deepEqual(await mixed.execute('record_activity', preview.preview), receipt);
assert.deepEqual(await mixed.execute('get_summary', {}), { count: 2, totalMinutes: 35 });
assert.deepEqual((await mixedJournal.entries(owner.uid, dayFor(date)))[0], oneTime.entry);

// Each adapter chooses its recording mode. Tool arguments cannot select another mode.
const fresh = { cards: [card], entries: [] };
const adjacent = new MemoryJournal({ demo: { cards: [card], entries: [] } });
let neighbors = [];
for (const instant of [now - 15 * 60_000, now]) {
  const quick = planRecording(fresh, { cardId: card.id }, instant);
  fresh.entries = quick.entries;
  const ray = prepareRecording(account, {
    duration: String(card.duration), end: new Date(instant), note: '',
  }, undefined, instant);
  neighbors = saveActivity(neighbors, ray.entry).entries;
  const session = createJournalApplication({ journal: adjacent, drafts: new ChatDrafts(), clock: () => instant }, owner);
  const draft = await session.execute('preview_activity', { operationId: 'adjacent_' + instant, cardId: card.id });
  assert.equal(draft.preview.durationMinutes, card.duration);
  assert.equal((await session.execute('record_activity', draft.preview)).status, 'saved');
}
assert.deepEqual(fresh.entries.map(fields), neighbors.map(fields));
assert.deepEqual(fresh.entries.map(entry => entry.duration), [30]);
const saved = await adjacent.entries(owner.uid, dayFor(date));
assert.deepEqual(saved.map(entry => entry.duration), [15, 15]);
assert.equal(summarizeDay(saved, date).totalMinutes, summarizeDay(neighbors, date).totalMinutes);
for (const extra of [{ mode: 'merge' }, { policy: 'allow' }]) {
  await assert.rejects(app.execute('preview_activity', {
    operationId: 'forged', cardId: card.id, ...extra,
  }), { code: 'INVALID_INPUT' });
}

// The Web editor rounds to minutes. Raycast and the hosted journal reject any future instant.
const early = now - 30_000;
const webFuture = planRecording(fresh, { ...form, time: '12:00', duration: '' }, early);
assert.equal(webFuture.entry.end, now);
assert.throws(() => prepareRecording(account, { duration: '', end: new Date(now), note }, undefined, early));
const strict = createJournalApplication({ journal, drafts: new ChatDrafts(), clock: () => early }, owner);
await assert.rejects(strict.execute('preview_activity', {
  operationId: 'future', cardId: card.id, endTime: date + 'T12:00:00+02:00',
}), { code: 'INVALID_INPUT' });

assert.throws(() => planRecording(fresh, { ...form, time: '02:30', duration: '' }, now), RangeError);
await assert.rejects(app.execute('preview_activity', {
  operationId: 'missing_hour', cardId: card.id, endTime: date + 'T02:30:00+01:00',
}), { code: 'INVALID_INPUT' });
const repeated = '2026-10-25T02:30:00+01:00';
const autumn = Date.parse('2026-10-25T03:00:00+01:00');
const original = prepareRecording(account, {
  duration: '', end: new Date(repeated), note,
}, undefined, autumn).entry;
const edit = planRecording({ cards: [], entries: [original] }, {
  original, date: '2026-10-25', time: '02:30', duration: '', note,
}, autumn);
assert.deepEqual(edit.entry, original);
const fallback = createJournalApplication({ journal, drafts: new ChatDrafts(), clock: () => autumn }, owner);
const second = await fallback.execute('preview_activity', {
  operationId: 'second_hour', cardId: card.id, endTime: repeated, durationMinutes: null, note,
});
assert.equal(Date.parse(second.preview.endTime), original.end);
process.stdout.write('Web, Raycast and the journal application passed the synthetic recording checks.\n');
