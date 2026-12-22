import assert from 'node:assert/strict';
import test from 'node:test';
import { scopes, ServiceError, tools } from '../src/contracts.ts';
import type { Action, Approvals, Decision, Principal, Review } from '../src/contracts.ts';
import { decide, MemoryApprovals, requireAccess } from '../src/policy/index.ts';

const caller: Principal = { uid: 'user-a', clientId: 'client-a', scopes: Object.values(scopes) };
const history: Review = {
  action: 'get_period_summary', arguments: { period: 'week', from: '2026-04-13', through: '2026-04-19' },
};
const merge: Review = {
  action: 'merge_activity',
  arguments: { cardId: 'walk', versions: [{ id: 'one', version: 3 }, { id: 'two', version: 1 }] },
};

async function expectFailure(run: () => Promise<void>, code: 'DENIED' | 'APPROVAL_REQUIRED') {
  await assert.rejects(run, error => error instanceof ServiceError && error.code === code);
}

const defaults: [Action, Decision][] = [
  ['list_cards', 'allow'],
  ['record_activity', 'allow'],
  ['get_summary', 'allow'],
  ['get_period_summary', 'ask'],
  ['merge_activity', 'ask'],
];

for (const [action, expected] of defaults) {
  test(`The most restrictive decision applies to ${action}.`, async () => {
    const scoped = { ...caller, scopes: [scopes[action]] };
    const request = { action, arguments: {} };
    assert.equal(decide(scoped, action), expected);
    const trusted = { ...scoped, policy: { [action]: 'allow' as const } };
    assert.equal(decide(trusted, action), action === 'merge_activity' ? 'ask' : 'allow');
    assert.equal(decide({ ...scoped, policy: { [action]: 'ask' } }, action), 'ask');
    const denied: Principal[] = [
      { ...caller, scopes: caller.scopes.filter(scope => scope !== scopes[action]), policy: { [action]: 'allow' } },
      { ...caller, policy: { [action]: 'deny' } },
    ];
    const unexpected = { consume: () => assert.fail('This decision must not consume approval.') };
    for (const principal of denied) {
      assert.equal(decide(principal, action), 'deny');
      await expectFailure(() => requireAccess(principal, request, unexpected), 'DENIED');
    }
    if (action !== 'merge_activity') await requireAccess(trusted, request, unexpected);
    if (expected === 'allow') await requireAccess(scoped, request, unexpected);
    else await expectFailure(() => requireAccess(scoped, request), 'APPROVAL_REQUIRED');
  });
}

test('Missing identities and unknown operations fail closed.', async () => {
  for (const identity of [undefined, null, {}, { ...caller, uid: ' ' }, { ...caller, clientId: '' },
    { ...caller, scopes: 'reports:read' }]) {
    await expectFailure(() => requireAccess(identity as Principal, history), 'DENIED');
  }
  for (const action of ['get_activities', 'delete_activity', 'grant', 'constructor', 'toString', '__proto__']) {
    assert.equal(decide(caller, action as Action), 'deny');
  }
  assert.deepEqual(tools, ['list_cards', 'record_activity', 'get_summary', 'get_period_summary']);
});

test('A period report cannot bypass a stricter daily summary preference.', async () => {
  const grants = { get_period_summary: 'allow' } as const;
  const ask: Principal = { ...caller, policy: { ...grants, get_summary: 'ask' } };
  const deny: Principal = { ...caller, policy: { ...grants, get_summary: 'deny' } };
  const approvals = new MemoryApprovals();
  await expectFailure(() => requireAccess(ask, history, approvals), 'APPROVAL_REQUIRED');
  approvals.grant(ask, history, 60_000);
  await expectFailure(() => requireAccess(deny, history, approvals), 'DENIED');
  await requireAccess(ask, history, approvals);
});

test('Model flags cannot authorize a read or a merge.', async () => {
  let reads = 0;
  for (const request of [history, merge]) {
    const flagged = { ...request, arguments: { ...request.arguments, approved: true } };
    await expectFailure(async () => {
      await requireAccess(caller, flagged, new MemoryApprovals());
      reads++;
    }, 'APPROVAL_REQUIRED');
  }
  assert.equal(reads, 0);
});

test('Only an explicit positive decision from a functioning approver counts.', async () => {
  for (const invalid of [true, { consume: true }, { consume: () => 'yes' }]) {
    await expectFailure(() => requireAccess(caller, history, invalid as unknown as Approvals), 'APPROVAL_REQUIRED');
  }
});

test('A caller cannot obtain a grant in advance of the required scope.', async () => {
  const approvals = new MemoryApprovals(() => 0);
  approvals.grant({ ...caller, scopes: [] }, history, 100);
  await expectFailure(() => requireAccess(caller, history, approvals), 'APPROVAL_REQUIRED');
});

test('A policy can require consent for an otherwise allowed operation.', async () => {
  const principal: Principal = { ...caller, policy: { get_summary: 'ask' } };
  const request: Review = { action: 'get_summary', arguments: {} };
  const approvals = new MemoryApprovals(() => 0);
  await expectFailure(() => requireAccess(principal, request, approvals), 'APPROVAL_REQUIRED');
  approvals.grant(principal, request, 100);
  await requireAccess(principal, request, approvals);
  await expectFailure(() => requireAccess(principal, request, approvals), 'APPROVAL_REQUIRED');
});

const mismatches: [string, Principal, Review][] = [
  ['account', { ...caller, uid: 'user-b' }, history],
  ['client', { ...caller, clientId: 'client-b' }, history],
  ['action', caller, { ...history, action: 'merge_activity' }],
  ['period', caller, { ...history, arguments: { ...history.arguments, period: 'month' } }],
  ['start date', caller, { ...history, arguments: { ...history.arguments, from: '2026-04-12' } }],
  ['end date', caller, { ...history, arguments: { ...history.arguments, through: '2026-04-20' } }],
];

for (const [field, principal, changed] of mismatches) {
  test(`Changing the ${field} cannot use or invalidate the original grant.`, async () => {
    const approvals = new MemoryApprovals(() => 0);
    approvals.grant(caller, history, 100);
    await expectFailure(() => requireAccess(principal, changed, approvals), 'APPROVAL_REQUIRED');
    await requireAccess(caller, history, approvals);
  });
}

test('A merge binds the reviewed versions by value and ignores object key order.', async () => {
  const approvals = new MemoryApprovals(() => 0);
  const versions = [{ id: 'one', version: 3 }, { id: 'two', version: 1 }];
  const request = { ...merge, arguments: { versions, cardId: 'walk' } };
  approvals.grant(caller, request, 100);
  versions[1].version++;
  await expectFailure(() => requireAccess(caller, request, approvals), 'APPROVAL_REQUIRED');
  versions[1].version--;
  versions.reverse();
  await expectFailure(() => requireAccess(caller, request, approvals), 'APPROVAL_REQUIRED');
  await requireAccess(caller, merge, approvals);
});

test('A later denial takes precedence over a valid grant.', async () => {
  const approvals = new MemoryApprovals(() => 0);
  approvals.grant(caller, history, 100);
  for (const principal of [{ ...caller, scopes: [] }, { ...caller, policy: { get_period_summary: 'deny' as const } }]) {
    await expectFailure(() => requireAccess(principal, history, approvals), 'DENIED');
  }
  await requireAccess(caller, history, approvals);
});

for (const [ttl, elapsed, valid] of [
  [100, 99, true], [100, 100, false], [100, 101, false], [0, 0, false],
  [-1, 0, false], [Infinity, 0, false], [NaN, 0, false],
] as const) {
  test(`A grant with TTL ${ttl} has validity ${valid} after ${elapsed} ms.`, () => {
    let now = 1000;
    const approvals = new MemoryApprovals(() => now);
    approvals.grant(caller, history, ttl);
    now += elapsed;
    assert.equal(approvals.consume(caller, history), valid);
  });
}

test('Revocation targets only the matching grant in the issuing store.', async () => {
  const approvals = new MemoryApprovals(() => 0);
  const other = { ...caller, clientId: 'client-b' };
  approvals.grant(caller, history, 100);
  approvals.grant(other, history, 100);
  approvals.revoke(caller, history);
  await expectFailure(() => requireAccess(caller, history, approvals), 'APPROVAL_REQUIRED');
  await expectFailure(() => requireAccess(other, history, new MemoryApprovals()), 'APPROVAL_REQUIRED');
  await requireAccess(other, history, approvals);
});

test('Only one of two attempts can consume a grant, even after renewal.', async () => {
  const approvals = new MemoryApprovals(() => 0);
  approvals.grant(caller, merge, 100);
  approvals.grant(caller, merge, 200);
  const attempt = () => Promise.resolve().then(() => requireAccess(caller, merge, approvals));
  const results = await Promise.allSettled([attempt(), attempt()]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const failure = results.find(result => result.status === 'rejected');
  assert.ok(failure?.reason instanceof ServiceError);
  assert.equal(failure.reason.code, 'APPROVAL_REQUIRED');
});
