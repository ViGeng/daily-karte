import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { signInPage, signInPolicy } from '../src/access/signin.ts';
import { scopes } from '../src/contracts.ts';

const nonce = randomBytes(18).toString('base64url');
const projectId = 'demo-daily-karte';
const origin = 'https://test.example';
const resume = origin + '/auth/test_grant';

test('The page binds its scripts, styles and sign-in frame to trusted configuration.', () => {
  const policy = signInPolicy(projectId, nonce);
  const page = signInPage(projectId, nonce, 'consent');
  assert.ok(policy.includes("script-src 'nonce-" + nonce + "'"));
  assert.ok(policy.includes("style-src 'nonce-" + nonce + "'"));
  assert.equal(page.split('nonce="' + nonce + '"').length, 3);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.ok(policy.includes('frame-src https://' + projectId + '.firebaseapp.com'));
  assert.doesNotMatch(policy, /\*|unsafe-eval|unsafe-inline/);
  assert.match(page, /ChatGPT can only read sample cards/);
  assert.doesNotMatch(page, /30 days|preview an activity|Always ask|operator/);
  assert.doesNotMatch(page, /firebase-firestore|\.innerHTML/);
  for (const [id, value] of [['bad.project', nonce], [projectId, nonce + '" onload="bad()']]) {
    assert.throws(() => signInPolicy(id, value));
    assert.throws(() => signInPage(id, value, 'login'));
  }
});

test('Journal login and consent disclose client-controlled writes and optional renewal.', () => {
  for (const prompt of ['login', 'consent'] as const) {
    const page = signInPage(projectId, nonce, prompt, {
      requested: [scopes.record_activity, scopes.record_activity, scopes.get_period_summary],
      renewable: true,
    });
    assert.equal(page.match(/preview an activity without saving it/g)?.length, 1);
    assert.match(page, /full preview before each save/);
    assert.match(page, /Allow read-only tools/);
    assert.match(page, /Always ask/);
    assert.match(page, /Automatic approval can skip the prompt/);
    assert.match(page, /cannot verify that you clicked Allow/);
    assert.match(page, /approve each monthly report separately in Daily Karte/);
    assert.match(page, /Access lasts five minutes/);
    assert.match(page, /up to 30 days/);
    assert.match(page, /does not renew automatically/);
    assert.match(page, /Disconnect the app.*operator to revoke access/);
  }
  const read = signInPage(projectId, nonce, 'consent', { requested: [scopes.get_summary] });
  assert.match(read, /today’s count/);
  assert.match(read, /Access lasts five minutes/);
  assert.doesNotMatch(read, /30 days|monthly report|full preview|Always ask/);
});

// The test runs the page's actual handlers with a simulated browser and no network.
async function browser(prompt: 'login' | 'consent', continueTo = resume, signedIn = true) {
  const page = signInPage(projectId, nonce, prompt);
  const source = page.match(/<script [^>]+>([\s\S]+?)<\/script>/)?.[1];
  assert.ok(source);
  const element = () => ({ disabled: true, textContent: '', onclick: async () => assert.fail() });
  const elements = { allow: element(), deny: element(), status: element() };
  const account = { email: 'person@example.test', getIdToken: async () => 'synthetic' };
  const auth = { currentUser: signedIn ? account : null, authStateReady: async () => {} };
  const events: string[] = [];
  const sdk = {
    initializeApp: () => ({}), initializeAuth: () => auth,
    inMemoryPersistence: 'memory', browserSessionPersistence: 'session',
    setPersistence: async (_: unknown, mode: string) => { events.push(mode); },
    signOut: async () => { auth.currentUser = null; events.push('signOut'); },
    GoogleAuthProvider: class {
      setCustomParameters(params: {prompt: string}) { assert.equal(params.prompt, 'select_account'); }
    },
    signInWithPopup: async () => {
      assert.equal(auth.currentUser, null);
      events.push('popup');
      return { user: account };
    },
  };
  const context = {
    URL, fakeSdk: sdk,
    document: { getElementById: (id: keyof typeof elements) => elements[id] },
    location: { origin, pathname: '/interaction/test', replace: (target: string) => events.push(target) },
    async fetch(path: string, options: RequestInit) {
      assert.equal(options.redirect, 'error');
      if (path === '/firebase-config') return Response.json({ projectId, authDomain: projectId + '.firebaseapp.com' });
      assert.equal(path, '/interaction/test');
      assert.equal(options.method, 'POST');
      assert.ok(new Headers(options.headers).has('Authorization'));
      const body = JSON.parse(String(options.body));
      assert.deepEqual(Object.keys(body), ['decision']);
      events.push(body.decision);
      return Response.json({ continueTo });
    },
  };
  const modules = /import\('https:\/\/www\.gstatic\.com\/firebasejs\/13\.2\.0\/firebase-(app|auth)\.js'\)/g;
  await runInNewContext(source.replace(modules, 'fakeSdk'), context);
  return { ...elements, events };
}

test('Login requires a fresh account choice and temporarily carries the session into consent.', async () => {
  const login = await browser('login');
  assert.deepEqual(login.events, ['signOut', 'memory']);
  await login.allow.onclick();
  assert.deepEqual(login.events, ['signOut', 'memory', 'popup', 'allow', 'session', resume]);
  const cancel = await browser('login');
  await cancel.deny.onclick();
  assert.deepEqual(cancel.events, ['signOut', 'memory']);
});

test('Both consent decisions require the same session and clear it before navigating.', async () => {
  for (const action of ['allow', 'deny'] as const) {
    const page = await browser('consent');
    assert.match(page.status.textContent, /person@example.test/);
    await page[action].onclick();
    assert.deepEqual(page.events, ['memory', action, 'signOut', resume]);
  }
  const expired = await browser('consent', resume, false);
  assert.ok(expired.allow.disabled && expired.deny.disabled);
  assert.match(expired.status.textContent, /Restart the connection/);
});

test('An unexpected continuation cannot redirect the browser or retain an active sign-in.', async () => {
  for (const target of ['https://other.invalid/auth/test', '//other.invalid/auth/test', '/mcp', '/auth/test?next=x']) {
    const page = await browser('login', target);
    await page.allow.onclick();
    assert.deepEqual(page.events, ['signOut', 'memory', 'popup', 'allow', 'signOut']);
    assert.match(page.status.textContent, /Restart the connection/);
  }
});
