import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Firestore, Timestamp } from '@google-cloud/firestore';
import { type Review, scopes } from '../src/contracts.ts';
import { FirestoreReportApprovals } from '../src/policy/reports.ts';

const week = { period: 'week', from: '2026-12-21', through: '2026-12-27' } as const;
const report: Review = { action: 'get_period_summary', arguments: week };
const principal = { uid: 'synthetic', clientId: 'local-client', scopes: [scopes.get_period_summary] };
const denied = { code: 'DENIED', message: 'DENIED' };

test('Review creation rejects unsafe identities, non-report arguments and incomplete periods before storage.', async () => {
  const approvals = new FirestoreReportApprovals({} as Firestore);
  for (const caller of [
    { ...principal, uid: 'a/b' }, { ...principal, clientId: 'client\n' }, { ...principal, scopes: [] },
    { ...principal, policy: { get_summary: 'deny' as const } },
  ]) await assert.rejects(approvals.consume(caller, report), denied);
  await assert.rejects(approvals.consume(principal, { ...report, action: 'get_summary' }), denied);
  for (const args of [
    { ...week, from: '2026-12-22' }, { ...week, through: '2026-12-28' },
    { ...week, period: 'month' }, { ...week, note: 'must stay out' }, { ...week, approved: true },
  ]) await assert.rejects(approvals.consume(principal, { ...report, arguments: args }), denied);
  await assert.rejects(approvals.consume(principal, report, AbortSignal.abort()), denied);
  await assert.rejects(approvals.list('../users'), denied);
});

const host = process.env.FIRESTORE_EMULATOR_HOST;
const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/.exec(host ?? '');
const local = {
  skip: loopback && Number(loopback[1]) <= 65535 ? false : 'The test requires the local Firestore emulator.',
  timeout: 20_000,
};

function fixture(t: TestContext) {
  assert.ok(host && !local.skip);
  const db = new Firestore({ projectId: 'demo-daily-karte', host, ssl: false });
  const caller = { ...principal, uid: 'review-' + randomUUID() };
  const ref = db.collection('mcpReportReviews').doc(caller.uid);
  const clock = { now: Date.now() };
  const options = { now: () => clock.now };
  const owner = new FirestoreReportApprovals(db, options);
  const requester = new FirestoreReportApprovals(db, options);
  t.after(async () => {
    try { await ref.delete(); } finally { await db.terminate(); }
  });
  async function prompt() {
    for (let i = 0; i < 100; i++) {
      const [pending] = await owner.list(caller.uid);
      if (pending) return pending;
      await delay(50);
    }
    assert.fail('The owner did not receive a review.');
  }
  return { db, caller, clock, ref, owner, requester, prompt };
}

test('Independent Firestore reviewers can approve only the original request once.', local, async t => {
  const { caller, clock, owner, requester, ref, prompt } = fixture(t);
  const result = requester.consume(caller, report);
  const request = await prompt();
  const { uid, clientId } = caller;
  assert.deepEqual(request, { id: request.id, clientId, ...week, expiresAt: clock.now + 60_000 });
  assert.deepEqual((await ref.get()).data(), {
    ...request, state: 'pending', expiresAt: Timestamp.fromMillis(request.expiresAt),
  });
  const other = 'other-' + randomUUID();
  assert.deepEqual(await owner.list(other), []);
  assert.equal(await owner.decide(other, request.id, 'allow'), false);
  assert.equal(await owner.decide(uid, randomUUID(), 'allow'), false);
  await assert.rejects(owner.consume({ ...caller, clientId: 'other-client' }, report), denied);
  const attempts = await Promise.all([
    owner.decide(uid, request.id, 'allow'), requester.decide(uid, request.id, 'allow'),
  ]);
  assert.equal(attempts.filter(Boolean).length, 1);
  assert.equal(await result, true);
  assert.equal((await ref.get()).exists, false);

  const second = assert.rejects(requester.consume(caller, report), denied);
  const next = await prompt();
  assert.notEqual(next.id, request.id);
  assert.equal(await owner.decide(uid, request.id, 'allow'), false);
  assert.equal(await owner.decide(uid, next.id, 'deny'), true);
  await second;
  assert.equal((await ref.get()).exists, false);
});

test('Expiry frees the review slot without letting an old listener delete its replacement.', local, async t => {
  const { caller, clock, owner, requester, ref, prompt } = fixture(t);
  const expired = assert.rejects(requester.consume(caller, report), denied);
  const original = await prompt();
  clock.now = original.expiresAt;
  assert.deepEqual(await owner.list(caller.uid), []);
  assert.equal(await owner.decide(caller.uid, original.id, 'allow'), false);
  const controller = new AbortController();
  const replacement = assert.rejects(requester.consume(caller, report, controller.signal), denied);
  const current = await prompt();
  await expired;
  assert.deepEqual(await owner.list(caller.uid), [current]);
  controller.abort();
  await replacement;
  assert.equal(await owner.decide(caller.uid, current.id, 'allow'), false);
  assert.equal((await ref.get()).exists, false);
});

test('An altered approval and an unanswered prompt cannot release a report.', local, async t => {
  const { caller, requester, ref, prompt, db } = fixture(t);
  const changed = assert.rejects(requester.consume(caller, report), denied);
  await prompt();
  await ref.update({ state: 'allow', clientId: 'changed-client' });
  await changed;
  const short = new FirestoreReportApprovals(db, { timeoutMs: 200 });
  await assert.rejects(short.consume(caller, report), denied);
  assert.equal((await ref.get()).exists, false);
});
