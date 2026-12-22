import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { ServiceError } from '../contracts.ts';
import { identifier } from '../domain/index.ts';
import type { OwnerAuth } from '../owner.ts';

const projectId = 'demo-daily-karte';

export function emulatorHost() {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '';
  const local = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(host);
  if (!local || Number(local[1]) > 65535) throw new Error('A loopback Auth emulator is required.');
  return host;
}

export function openAuthEmulator() {
  const host = emulatorHost();
  const app = initializeApp({
    projectId,
    // The emulator supplies its own authorization. The SDK must never fall back to ADC.
    credential: { async getAccessToken() { throw new Error('Cloud credentials are disabled.'); } },
  }, 'local-owner-' + randomUUID());
  return { host, admin: getAuth(app), close: () => deleteApp(app) };
}

export function createEmulatorAuth() {
  const emulator = openAuthEmulator();
  let closed = false;
  const active = () => !closed && process.env.FIREBASE_AUTH_EMULATOR_HOST === emulator.host;
  const auth = {
    async verifyIdToken(value: string, checkRevoked: true) {
      if (!active() || checkRevoked !== true) throw new ServiceError('UNAUTHENTICATED');
      const verified = await emulator.admin.verifyIdToken(value, true).catch(() => undefined);
      if (!active() || !verified || verified.aud !== projectId
        || verified.iss !== 'https://securetoken.google.com/' + projectId
        || verified.uid !== verified.sub || !identifier.safeParse(verified.uid).success
        || verified.firebase?.sign_in_provider !== 'google.com') {
        throw new ServiceError('UNAUTHENTICATED');
      }
      const { uid, sub, aud, iss, firebase } = verified;
      return { uid, sub, aud, iss, firebase: { sign_in_provider: firebase.sign_in_provider } };
    },
  } satisfies OwnerAuth;
  return {
    auth,
    async close() {
      if (closed) return;
      closed = true;
      await emulator.close();
    },
  };
}
