import assert from 'node:assert/strict';
import { planRecording } from '../dist/recording.js';
import { summarizeDay } from '../dist/model.js';
import { todayPresentation } from '../raycast/src/lib/presentation.ts';
import { prepareRecording } from '../raycast/src/lib/forms.ts';
import { createJournalApplication } from '../server/src/application.ts';
import { ChatDrafts } from '../server/src/policy/drafts.ts';
import { MemoryJournal } from '../server/src/store/index.ts';
import { dayFor } from '../server/src/domain/index.ts';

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
process.stdout.write('Web, Raycast and the journal application agreed on the synthetic recordings and totals.\n');
