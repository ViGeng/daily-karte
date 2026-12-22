import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createEmulatorAuth, openAuthEmulator } from '../src/access/firebase.ts';
import { deleteTestUser, signInAnonymous, signInGoogle, signInProvider } from './firebase-login.ts';

const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const required = process.env.REQUIRE_AUTH_PILOT === '1';
const local = {
  skip: !host && !required ? 'The account pilot requires a loopback Auth emulator.' : false,
  timeout: 15_000,
};
const unauthorized = { code: 'UNAUTHENTICATED' };

function restoreHost() {
  if (host === undefined) delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
  else process.env.FIREBASE_AUTH_EMULATOR_HOST = host;
}

test('Firebase Admin refuses a missing or non-loopback Auth emulator.', () => {
  try {
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    assert.throws(createEmulatorAuth, /loopback/);
    for (const invalid of ['127.0.0.1:0', '127.0.0.1:65536', 'localhost:9099', 'auth.example:9099',
      'http://127.0.0.1:9099', '127.0.0.1:9099/path', '127.0.0.1:9099@example.invalid']) {
      process.env.FIREBASE_AUTH_EMULATOR_HOST = invalid;
      assert.throws(createEmulatorAuth, /loopback/);
    }
  } finally {
    restoreHost();
  }
});

test('Only a Google session from the configured local project can identify an owner.', local, async t => {
  const { auth, close } = createEmulatorAuth();
  t.after(close);
  const google = await signInGoogle(randomUUID());
  t.after(() => deleteTestUser(google.uid));
  const anonymous = await signInAnonymous();
  t.after(() => deleteTestUser(anonymous.uid));
  const other = await signInProvider(randomUUID(), 'apple.com');
  t.after(() => deleteTestUser(other.uid));
  const owner = await auth.verifyIdToken(google.idToken, true);
  assert.deepEqual(owner, {
    uid: google.uid, sub: google.uid, aud: 'demo-daily-karte',
    iss: 'https://securetoken.google.com/demo-daily-karte', firebase: { sign_in_provider: 'google.com' },
  });
  await assert.rejects(auth.verifyIdToken(anonymous.idToken, true), unauthorized);
  await assert.rejects(auth.verifyIdToken(other.idToken, true), unauthorized);
  await assert.rejects(auth.verifyIdToken('malformed', true), unauthorized);
  try {
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    await assert.rejects(auth.verifyIdToken(google.idToken, true), unauthorized);
    process.env.FIREBASE_AUTH_EMULATOR_HOST = host === '127.0.0.1:9098' ? '127.0.0.1:9099' : '127.0.0.1:9098';
    await assert.rejects(auth.verifyIdToken(google.idToken, true), unauthorized);
  } finally {
    restoreHost();
  }
  await close();
  await assert.rejects(auth.verifyIdToken(google.idToken, true), unauthorized);
});

test('Firebase Admin rejects disabled accounts and revoked sessions on the next check.', local, async t => {
  const { auth, close } = createEmulatorAuth();
  t.after(close);
  const emulator = openAuthEmulator();
  t.after(emulator.close);
  const disabled = await signInGoogle(randomUUID());
  t.after(() => deleteTestUser(disabled.uid));
  const revoked = await signInGoogle(randomUUID());
  t.after(() => deleteTestUser(revoked.uid));
  await auth.verifyIdToken(disabled.idToken, true);
  await auth.verifyIdToken(revoked.idToken, true);
  await emulator.admin.updateUser(disabled.uid, { disabled: true });
  await assert.rejects(auth.verifyIdToken(disabled.idToken, true), unauthorized);
  // Firebase stores revocation and login timestamps in whole seconds.
  await delay(1000);
  await emulator.admin.revokeRefreshTokens(revoked.uid);
  await assert.rejects(auth.verifyIdToken(revoked.idToken, true), unauthorized);
});
