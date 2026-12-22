import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { reviewPage } from '../src/access/review-page.ts';

const nonce = randomBytes(18).toString('base64url');
const projectId = 'demo-daily-karte';
const report = {
  id: randomUUID(), period: 'month', from: '2026-12-01', through: '2026-12-31',
  clientId: 'https://client.example', expiresAt: Date.now() + 60_000,
};

test('The owner page uses a validated project and in-memory sign-in.', () => {
  assert.throws(() => reviewPage('bad.project', nonce));
  assert.throws(() => reviewPage(projectId, nonce + '" onclick="test()'));
  const { html } = reviewPage(projectId, nonce);
  assert.match(html, /inMemoryPersistence/);
  assert.match(html, /id="request" hidden/);
  assert.doesNotMatch(html, /record_activity|save an activity|weekly report|cardId|id="capture"/i);
  assert.doesNotMatch(html, /\.innerHTML|localStorage|sessionStorage|browserSessionPersistence|firebase-firestore/);
});

async function browser(queue: unknown[][], status = 204, config = projectId) {
  const { html } = reviewPage(projectId, nonce);
  const source = html.match(/<script [^>]+>([\s\S]+?)<\/script>/)?.[1];
  assert.ok(source);
  const element = () => ({ disabled: true, hidden: true, textContent: '', onclick: async () => assert.fail() });
  const elements: Record<string, ReturnType<typeof element>> = {};
  for (const [, id] of html.matchAll(/ id="(\w+)"/g)) elements[id] = element();
  const user = { email: 'person@example.test', getIdToken: async () => 'synthetic' };
  const auth = { currentUser: user };
  const fakeSdk = {
    initializeApp: () => ({}), initializeAuth: () => auth,
    GoogleAuthProvider: class {
      setCustomParameters(params: {prompt: string}) { assert.equal(params.prompt, 'select_account'); }
    },
    signInWithPopup: async () => ({ user }),
  };
  const reads: string[] = [];
  const decisions: unknown[] = [];
  let tick: (() => Promise<void> | void) | undefined;
  const context = {
    fakeSdk, AbortSignal,
    document: { getElementById: (id: string) => elements[id] },
    setTimeout(fn: () => Promise<void>) { tick = fn; },
    clearTimeout() { tick = undefined; },
    async fetch(path: string, options: RequestInit) {
      assert.equal(options.redirect, 'error');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.credentials, 'omit');
      if (path === '/firebase-config') return Response.json({ projectId: config, authDomain: config + '.firebaseapp.com' });
      assert.ok(new Headers(options.headers).has('Authorization'));
      if (path === '/review/pending') {
        assert.equal(options.method, 'GET');
        reads.push(path);
        return Response.json({ pending: queue.shift() ?? [] });
      }
      assert.equal(path, '/review/decision');
      assert.equal(options.method, 'POST');
      decisions.push(JSON.parse(String(options.body)));
      return new Response(null, { status });
    },
  };
  const modules = /import\('https:\/\/www\.gstatic\.com\/firebasejs\/[\d.]+\/firebase-(app|auth)\.js'\)/g;
  await runInNewContext(source.replace(modules, 'fakeSdk'), context);
  return { elements, decisions, reads, tick: () => { assert.ok(tick); return tick(); } };
}

test('The page stops polling at the first request and sends only the explicit choice once.', async () => {
  for (const decision of ['allow', 'deny']) {
    const { elements: el, tick, reads, decisions } = await browser([[], [report]]);
    assert.equal(reads.length, 0);
    await el.login.onclick();
    assert.equal(el.request.hidden, true);
    assert.match(el.status.textContent, /Waiting/);
    await tick();
    assert.equal(el.request.hidden, false);
    assert.match(el.account.textContent, /person@example.test/);
    assert.match(el.title.textContent, /monthly/);
    assert.equal(el.client.textContent, report.clientId);
    assert.equal(el.dates.textContent, report.from + ' through ' + report.through);
    assert.ok(el.expiry.textContent);
    assert.equal(decisions.length, 0);
    await Promise.all([el[decision].onclick(), el.allow.onclick()]);
    assert.deepEqual(decisions, [{ id: report.id, decision }]);
    assert.equal(reads.length, 2);
    assert.equal(el.request.hidden, true);
    assert.equal(el.refresh.hidden, false);
    assert.match(el.status.textContent, decision === 'allow' ? /approved/ : /denied/);
  }
});

test('Expiry never substitutes another report. The user must check again.', async () => {
  const next = { ...report, id: randomUUID(), from: '2027-01-01', through: '2027-01-31' };
  const { elements: el, tick, reads, decisions } = await browser([[report], [next]], 409);
  await el.login.onclick();
  await tick();
  await el.allow.onclick();
  assert.equal(reads.length, 1);
  assert.equal(decisions.length, 0);
  assert.ok(el.request.hidden && el.allow.disabled && el.deny.disabled);
  await el.refresh.onclick();
  assert.match(el.title.textContent, /monthly/);
  await el.allow.onclick();
  assert.deepEqual(decisions, [{ id: next.id, decision: 'allow' }]);
  assert.match(el.status.textContent, /no longer available/);
});

test('Only a single monthly report can enable a decision.', async () => {
  for (const pending of [
    [report, report],
    [{ ...report, period: 'week' }],
    [{ ...report, action: 'record_activity' }],
  ]) {
    const { elements: el, decisions } = await browser([pending]);
    await el.login.onclick();
    assert.ok(el.request.hidden && el.allow.disabled && el.deny.disabled);
    await el.allow.onclick();
    assert.deepEqual(decisions, []);
  }
});

test('A mismatched Firebase project or an expired request cannot enable a decision.', async () => {
  const invalid = await browser([[report]], 204, 'other');
  assert.ok(invalid.elements.login.disabled);
  assert.equal(invalid.reads.length, 0);
  const page = await browser([[{ ...report, expiresAt: Date.now() - 1 }]]);
  await page.elements.login.onclick();
  assert.match(page.elements.status.textContent, /no longer available/);
  assert.ok(page.elements.request.hidden);
  assert.equal(page.decisions.length, 0);
});
