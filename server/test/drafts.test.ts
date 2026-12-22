import assert from 'node:assert/strict';
import test from 'node:test';
import { createEntry, type Card, type Entry } from 'daily-karte';
import { type Capture, type Principal, scopes } from '../src/contracts.ts';
import { dayFor } from '../src/domain/index.ts';
import { ChatDrafts } from '../src/policy/drafts.ts';
import { MemoryJournal } from '../src/store/index.ts';

const owner: Principal = {
  uid: 'demo', linkId: 'linked', clientId: 'client', scopes: [scopes.record_activity],
  policy: { record_activity: 'ask', merge_activity: 'deny' },
};
const input = { operationId: 'capture', cardId: 'reading', note: 'One chapter' };
const expired = { code: 'PREVIEW_REQUIRED' };
const overlap = { code: 'ACTIVITY_OVERLAP' };
const reading: Card = { id: 'reading', name: 'Reading', duration: 25, color: 'sage', icon: 'book' };

function setup(date = '2026-03-29T01:59:50.000+01:00', existing: Entry[] = []) {
  let now = Date.parse(date);
  const day = dayFor(date.slice(0, 10));
  const journal = new MemoryJournal({ demo: { cards: [reading], entries: existing } });
  const services = { journal, clock: () => now };
  const drafts = new ChatDrafts();
  async function preview(args: Capture = input) {
    const result = await drafts.preview(services, owner, args);
    assert.equal(result.status, 'preview');
    return result.preview;
  }
  return {
    drafts, services, preview, entries: () => journal.entries(owner.uid, day),
    advance(ms: number) { now += ms; },
  };
}

const priorEnd = Date.parse('2025-02-11T01:40:00+01:00');
const prior = createEntry(reading, { now: priorEnd, duration: 120, note: 'Previous chapters' });
const later = '2025-02-11T02:45:00+01:00';
const followUp = { ...input, endTime: '2025-02-11T02:10:00+01:00', durationMinutes: 30 };

test('A 30-minute append preserves the preceding 120 minutes and never fills a gap.', async () => {
  for (const gap of [0, 1, 5, 6]) {
    const { drafts, services, preview, entries } = setup(later, [prior]);
    const args = { ...followUp, endTime: '2025-02-11T02:' + (10 + gap) + ':00+01:00' };
    const data = await preview(args);
    assert.equal(data.durationMinutes, 30);
    assert.equal(data.note, input.note);
    assert.deepEqual(await entries(), [prior]);
    const saved = await drafts.submit(services, owner, data);
    assert.equal(saved.merged, false);
    assert.deepEqual(await drafts.submit(services, owner, data), saved);
    await assert.rejects(preview({ ...args, operationId: 'duplicate' }), overlap);
    const [original, next, ...rest] = await entries();
    assert.deepEqual(original, prior);
    assert.equal(next.id, saved.entryId);
    assert.equal(next.start, priorEnd + gap * 60_000);
    assert.equal(next.end, Date.parse(args.endTime));
    assert.equal(next.duration, 30);
    assert.equal(next.note, input.note);
    assert.deepEqual(rest, []);
  }
});

test('Only timed intervals on the same card block a preview when they intersect.', async () => {
  const blocked = setup(later, [prior]);
  await assert.rejects(blocked.preview({ ...followUp, durationMinutes: 31 }), overlap);
  assert.deepEqual(await blocked.entries(), [prior]);
  const point = await blocked.preview({ ...input, durationMinutes: null, endTime: '2025-02-11T01:30:00+01:00' });
  assert.equal(point.durationMinutes, null);
  const inside = Date.parse('2025-02-11T02:00:00+01:00');
  for (const other of [
    createEntry(reading, { now: inside, duration: null }),
    createEntry({ ...reading, id: 'other' }, { now: inside, duration: 10 }),
  ]) {
    const { drafts, services, preview, entries } = setup(later, [other]);
    const saved = await drafts.submit(services, owner, await preview(followUp));
    assert.equal(saved.merged, false);
    assert.deepEqual((await entries())[0], other);
  }
});

test('A competing same-card interval inserted after preview blocks the commit without altering the journal.', async () => {
  const { drafts, services, preview, entries } = setup(later);
  const proposed = await preview(followUp);
  const competing = new ChatDrafts();
  const result = await competing.preview(services, owner, {
    ...input, operationId: 'competing', endTime: '2025-02-11T02:00:00+01:00', durationMinutes: 10,
  });
  assert.equal(result.status, 'preview');
  await competing.submit(services, owner, result.preview);
  const before = await entries();
  assert.equal(before.length, 1);
  await assert.rejects(drafts.submit(services, owner, proposed), overlap);
  assert.deepEqual(await entries(), before);
});

test('A preview freezes the Berlin offset, end time and card default across the spring clock change.', async () => {
  const { drafts, services, preview, entries, advance } = setup();
  const data = await preview();
  assert.equal(data.endTime, '2026-03-29T01:59:50.000+01:00');
  assert.equal(data.durationMinutes, 25);
  advance(20_000);
  assert.deepEqual(await entries(), []);
  const saved = await drafts.submit(services, owner, data);
  const [entry] = await entries();
  assert.equal(entry.end, Date.parse(data.endTime));
  assert.equal(entry.id, saved.entryId);
  assert.equal(entry.note, data.note);
  const restart = new ChatDrafts();
  await assert.rejects(restart.submit(services, owner, data), expired);
  assert.deepEqual(await restart.preview(services, owner, input), saved);
  await assert.rejects(restart.preview(services, owner, { ...input, note: 'Changed' }), { code: 'CONFLICT' });
  assert.equal((await entries()).length, 1);
});

test('A preview expires after three minutes, including when identity revalidation takes the remaining time.', async () => {
  const { drafts, services, preview, entries, advance } = setup();
  const data = await preview();
  advance(179_999);
  await assert.rejects(drafts.submit({ ...services, beforeReadResponse: async () => advance(1) }, owner, data), expired);
  await assert.rejects(drafts.submit(services, owner, data), expired);
  const next = await preview();
  assert.equal(next.endTime, '2026-03-29T03:02:50.000+02:00');
  await assert.rejects(drafts.submit(services, owner, data), expired);
  assert.deepEqual(await entries(), []);
});

test('A different client, changed link, cancellation or Berlin midnight invalidates the submission.', async () => {
  const { drafts, services, preview, entries, advance } = setup('2026-09-10T23:59:50+02:00');
  const data = await preview();
  for (const change of [{ clientId: 'another' }, { linkId: 'other' }, { scopes: [] }]) {
    await assert.rejects(drafts.submit(services, { ...owner, ...change }, data), { code: 'DENIED' });
  }
  await assert.rejects(drafts.submit({ ...services, signal: AbortSignal.abort() }, owner, data), { code: 'DENIED' });
  advance(10_000);
  await assert.rejects(drafts.submit(services, owner, data), expired);
  assert.deepEqual(await entries(), []);
});

test('While a save is in flight, competing submits and replacements cannot race the receipt.', async () => {
  const { drafts, services, preview, entries } = setup();
  const data = await preview();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = drafts.submit({ ...services, beforeReadResponse: () => gate }, owner, data);
  await assert.rejects(drafts.submit(services, owner, data), { code: 'CONFLICT' });
  await assert.rejects(preview(), { code: 'CONFLICT' });
  release();
  const saved = await first;
  assert.deepEqual(await drafts.submit(services, owner, data), saved);
  assert.equal((await entries()).length, 1);
});
