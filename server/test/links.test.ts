import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Firestore } from '@google-cloud/firestore';
import { createLinkedResource, linkAccount, linkId, unlinkAccount } from '../src/access/links.ts';
import { execute } from '../src/application.ts';
import type { Approvals } from '../src/contracts.ts';
import { decide } from '../src/policy/index.ts';
import { FirestoreJournal } from '../src/store/index.ts';

const issuer = 'https://issuer.example';
const clientId = 'local-client';
const base = { resource: 'https://journal.example/mcp', issuer, jwksUrl: issuer + '/jwks', clientId };
const reads = ['cards:read', 'summary:read', 'reports:read'];

function fixture(db: Firestore, subject: string, changes = {}, allowRecord = false) {
  return createLinkedResource({
    ...base, db, allowRecord,
    verifyClaims: async () => ({
      iss: issuer, aud: base.resource, client_id: clientId, sub: subject,
      scope: reads.join(' ') + ' activities:write activities:merge', exp: Math.floor(Date.now() / 1000) + 60,
      ...changes,
    }),
  });
}

test('A different issuer, audience or client cannot trigger a binding lookup.', async () => {
  const db = { collection: () => { throw new Error('The store must be unreachable.'); } } as unknown as Firestore;
  for (const changes of [{ iss: issuer + '/other' }, { aud: base.resource + '/other' }, { client_id: clientId + '2' }]) {
    await assert.rejects(fixture(db, 'fixture', changes).identity.verify('Bearer sample'), { code: 'UNAUTHENTICATED' });
  }
  await assert.rejects(fixture(db, 'fixture').identity.verify('Bearer sample'), { code: 'UNAVAILABLE' });
  assert.throws(() => createLinkedResource({ ...base, db, clientId: ' ' }));
  const link = { issuer, clientId, subject: 'fixture', uid: 'account-a' };
  for (const invalid of [{ issuer: 'http://example.org' }, { clientId: '' }, { subject: ' ' }, { uid: '../other' }]) {
    await assert.rejects(linkAccount(db, { ...link, ...invalid }), { code: 'INVALID_INPUT' });
  }
});

const host = process.env.FIRESTORE_EMULATOR_HOST;
const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/.exec(host ?? '');
const local = loopback && Number(loopback[1]) <= 65535;

test('A linked account can append only after approval and cannot merge or probe previous days.', {
  skip: local ? false : 'The test requires an explicit loopback FIRESTORE_EMULATOR_HOST.',
}, async t => {
  assert.ok(host && local);
  const { Firestore } = await import('@google-cloud/firestore');
  const db = new Firestore({ projectId: 'demo-daily-karte', host, ssl: false });
  const link = { issuer, clientId, subject: randomUUID(), uid: randomUUID() };
  const account = db.collection('users').doc(link.uid);
  const card = { id: 'walk', name: 'Walk', icon: 'leaf', color: 'sage', duration: 10 };
  t.after(async () => {
    try {
      await db.recursiveDelete(account);
      await db.collection('mcpAccountLinks').doc(linkId(link)).delete();
    } finally {
      await db.terminate();
    }
  });
  await linkAccount(db, link);
  await account.collection('cards').doc(card.id).create(card);
  const service = fixture(db, link.subject, { linkId: 'forged' }, true);
  assert.deepEqual(service.metadata.scopes_supported, [...reads, 'activities:write']);
  const caller = await service.identity.verify('Bearer sample');
  assert.equal(caller.linkId, linkId(link));
  assert.deepEqual(caller.scopes, [...reads, 'activities:write']);
  assert.equal(decide(caller, 'record_activity'), 'ask');
  assert.equal(decide(caller, 'merge_activity'), 'deny');
  assert.equal(decide(caller, 'get_period_summary'), 'ask');
  const readOnly = fixture(db, link.subject, { scope: 'cards:read' }, true);
  assert.equal(decide(await readOnly.identity.verify('Bearer sample'), 'record_activity'), 'deny');

  const journal = new FirestoreJournal(db, { requireLink: true });
  const clock = () => Date.parse('2026-12-22T13:00:00+01:00');
  const capture = { cardId: card.id, operationId: 'walk-1', note: 'Synthetic walk' };
  const reviews: string[] = [];
  const approvals: Approvals = {
    consume(principal, review) {
      assert.equal(principal.uid, link.uid);
      reviews.push(review.action);
      return true;
    },
  };
  const record = (args = {}) => execute({ journal, clock, approvals }, caller, 'record_activity', { ...capture, ...args });
  await assert.rejects(record({ linkId: caller.linkId }), { code: 'INVALID_INPUT' });
  await assert.rejects(record({ endTime: '2026-12-21T23:59:00+01:00' }), { code: 'DENIED' });
  await assert.rejects(execute({ journal, clock }, caller, 'record_activity', capture), { code: 'APPROVAL_REQUIRED' });
  const editDuringReview = {
    async consume() {
      await account.collection('cards').doc(card.id).update({ duration: 45 });
      return true;
    },
  };
  await assert.rejects(execute({ journal, clock, approvals: editDuringReview }, caller, 'record_activity', capture),
    { code: 'CONFLICT' });
  assert.equal((await account.collection('entries').get()).size, 0);
  assert.equal((await account.collection('mcpReceipts').get()).size, 0);
  await account.collection('cards').doc(card.id).set(card);
  const saved = await record();
  assert.ok('entryId' in saved && !saved.merged);
  assert.deepEqual(await record(), saved);
  await assert.rejects(record({ durationMinutes: 21 }), { code: 'CONFLICT' });
  await assert.rejects(record({ operationId: 'duplicate' }), { code: 'ACTIVITY_OVERLAP' });
  const unlinkDuringReview = {
    async consume() {
      await unlinkAccount(db, link);
      return true;
    },
  };
  const queued = { ...capture, operationId: 'in-flight', durationMinutes: null };
  await assert.rejects(execute({ journal, clock, approvals: unlinkDuringReview }, caller, 'record_activity', queued),
    { code: 'DENIED' });
  await assert.rejects(record(), { code: 'DENIED' });
  await assert.rejects(record({ operationId: 'revoked', durationMinutes: null }), { code: 'DENIED' });
  assert.deepEqual(reviews, ['record_activity']);
  const rows = await account.collection('entries').get();
  assert.equal(rows.size, 1);
  assert.equal(rows.docs[0].id, saved.entryId);
  assert.equal(rows.docs[0].get('duration'), card.duration);
  assert.equal(rows.docs[0].get('note'), capture.note);
  assert.deepEqual((await account.collection('mcpReceipts').get()).docs.map(doc => doc.id), [capture.operationId]);
});

test('The emulator isolates linked users and clients and preserves revocation across restarts.', {
  skip: local ? false : 'The test requires an explicit loopback FIRESTORE_EMULATOR_HOST.',
}, async t => {
  assert.ok(host && local);
  const { Firestore } = await import('@google-cloud/firestore');
  const db = new Firestore({ projectId: 'demo-daily-karte', host, ssl: false });
  const first = { issuer, clientId, subject: 'one/' + randomUUID(), uid: randomUUID() };
  const second = { issuer, clientId, subject: 'two/' + randomUUID(), uid: randomUUID() };
  const otherClient = { ...first, clientId: 'other-client', uid: second.uid };
  const otherIssuer = { ...first, issuer: issuer + '/tenant', uid: second.uid };
  const refs = [first, second, otherClient, otherIssuer].map(item => db.collection('mcpAccountLinks').doc(linkId(item)));
  t.after(async () => {
    try {
      await Promise.all(refs.map(ref => ref.delete()));
    } finally {
      await db.terminate();
    }
  });

  const a = fixture(db, first.subject, { uid: second.uid, email: second.subject, policy: { get_period_summary: 'allow' } });
  const b = fixture(db, second.subject);
  assert.deepEqual(a.metadata.scopes_supported, reads);
  await Promise.all([otherIssuer, otherClient, second].map(item => linkAccount(db, item)));
  await assert.rejects(a.identity.verify('Bearer sample'), { code: 'UNAUTHENTICATED' });
  await linkAccount(db, first);
  await linkAccount(db, first);
  assert.deepEqual((await refs[0].get()).data(), { uid: first.uid, active: true });
  const wrongOwner = { ...first, uid: second.uid };
  await assert.rejects(linkAccount(db, wrongOwner), { code: 'CONFLICT' });
  await assert.rejects(unlinkAccount(db, wrongOwner), { code: 'CONFLICT' });

  const caller = await a.identity.verify('Bearer sample');
  assert.equal(caller.uid, first.uid);
  assert.deepEqual(caller.scopes, reads);
  assert.equal(decide(caller, 'get_period_summary'), 'ask');
  for (const action of ['list_cards', 'get_summary'] as const) assert.equal(decide(caller, action), 'allow');
  for (const action of ['record_activity', 'merge_activity'] as const) assert.equal(decide(caller, action), 'deny');
  const writeOnly = fixture(db, first.subject, { scope: 'activities:write' });
  await assert.rejects(writeOnly.identity.verify('Bearer sample'), { code: 'DENIED' });

  await unlinkAccount(db, first);
  await assert.rejects(a.identity.verify('Bearer sample'), { code: 'UNAUTHENTICATED' });
  await assert.rejects(linkAccount(db, first), { code: 'CONFLICT' });
  await assert.rejects(linkAccount(db, wrongOwner), { code: 'CONFLICT' });
  await assert.rejects(fixture(db, first.subject).identity.verify('Bearer sample'), { code: 'UNAUTHENTICATED' });
  assert.equal((await b.identity.verify('Bearer sample')).uid, second.uid);

  for (const invalid of [{ uid: '../other', active: true }, { uid: second.uid, active: 'false' },
    { uid: second.uid, active: true, approved: true }]) {
    await refs[1].set(invalid);
    await assert.rejects(b.identity.verify('Bearer sample'), { code: 'UNAVAILABLE' });
    await assert.rejects(linkAccount(db, second), { code: 'UNAVAILABLE' });
  }
});
