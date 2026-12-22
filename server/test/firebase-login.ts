import { z } from 'zod';
import { emulatorHost, openAuthEmulator } from '../src/access/firebase.ts';
import { identifier } from '../src/domain/index.ts';

const session = z.object({ localId: identifier, idToken: z.string().min(1) });

async function signIn(method: 'signInWithIdp' | 'signUp', body: Record<string, string>) {
  const base = 'http://' + emulatorHost() + '/identitytoolkit.googleapis.com/v1/accounts:';
  // The emulator requires a nonempty placeholder and routes it to its configured demo project.
  const response = await fetch(base + method + '?key=demo-daily-karte', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, returnSecureToken: true }),
  });
  if (!response.ok) throw new Error('The local Auth emulator rejected the test sign-in.');
  const parsed = session.safeParse(await response.json());
  if (!parsed.success) throw new Error('The local Auth emulator did not return a session.');
  return { uid: parsed.data.localId, idToken: parsed.data.idToken };
}

export function signInProvider(subject: string, providerId: 'google.com' | 'apple.com') {
  if (!identifier.safeParse(subject).success) throw new Error('A synthetic subject is required.');
  const claims = { sub: subject, email: subject + '@example.invalid', email_verified: true };
  return signIn('signInWithIdp', {
    requestUri: 'http://localhost',
    postBody: new URLSearchParams({ providerId, id_token: JSON.stringify(claims) }).toString(),
  });
}

export function signInGoogle(subject: string) {
  return signInProvider(subject, 'google.com');
}

export function signInAnonymous() {
  return signIn('signUp', {});
}

export async function deleteTestUser(uid: string) {
  const emulator = openAuthEmulator();
  try {
    await emulator.admin.deleteUser(uid);
  } finally {
    await emulator.close();
  }
}
