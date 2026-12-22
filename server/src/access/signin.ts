import { scopes } from '../contracts.ts';

export const sdk = 'https://www.gstatic.com/firebasejs/13.2.0';

function validate(projectId: string, nonce: string) {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) || !/^[a-zA-Z0-9+/_-]{22,128}={0,2}$/.test(nonce)) {
    throw new TypeError('The Firebase project or page nonce is invalid.');
  }
}

export function signInPolicy(projectId: string, nonce: string) {
  validate(projectId, nonce);
  return [
    "default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
    `script-src 'nonce-${nonce}' ${sdk}/ https://apis.google.com`,
    `style-src 'nonce-${nonce}'`,
    `frame-src https://${projectId}.firebaseapp.com`,
    "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com",
  ].join('; ');
}

const permissions = new Map([
  [scopes.list_cards, 'ChatGPT can list your card names and default durations.'],
  [scopes.get_summary, 'ChatGPT can read today’s count and total minutes in Berlin time.'],
  [scopes.record_activity, 'ChatGPT can preview an activity without saving it, then add it to today’s journal. It cannot change or delete existing entries.'],
  [scopes.get_period_summary, 'ChatGPT can read daily totals for the current week in Berlin. You must approve each monthly report separately in Daily Karte.'],
]);

type JournalAccess = { requested: readonly string[]; renewable?: boolean };

function journalDescription({ requested, renewable }: JournalAccess) {
  if (!requested.length || requested.some(scope => !permissions.has(scope))) {
    throw new TypeError('The requested journal permissions are invalid.');
  }
  const items = [...new Set(requested)].map(scope => '<li>' + permissions.get(scope) + '</li>').join('');
  const recording = requested.includes(scopes.record_activity)
    ? '<p>To check the full preview before each save, choose <strong>Allow read-only tools</strong> or '
      + '<strong>Always ask</strong> in Dot or ChatGPT. Automatic approval can skip the prompt. '
      + 'Daily Karte cannot verify that you clicked Allow.</p>'
    : '';
  const renewal = renewable
    ? ' Your client can renew access for up to 30 days. If it does not renew automatically, reconnect to continue.'
    : '';
  return '<p>Use the Google account linked to your Daily Karte journal.</p><ul>' + items + '</ul>'
    + recording + '<p>Access lasts five minutes.' + renewal
    + ' Disconnect the app to stop using it or ask the operator to revoke access.</p>';
}

export function signInPage(projectId: string, nonce: string, prompt: 'login' | 'consent',
  journal?: JournalAccess) {
  validate(projectId, nonce);
  const login = prompt === 'login';
  const consent = journal ? 'Allow ChatGPT to use this journal?' : 'Allow ChatGPT to read sample cards?';
  const button = journal ? 'Allow journal access' : 'Allow sample access';
  const description = journal
    ? journalDescription(journal)
    : '<p>ChatGPT can only read sample cards in this test. It cannot access your journal or change your records.</p>';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect Daily Karte to ChatGPT</title>
<style nonce="${nonce}">
  * { box-sizing: border-box }
  body { margin: 0; background: #f6f7f5; color: #252e28; font: 1rem/1.5 system-ui, sans-serif;
    display: grid; min-height: 100svh; place-items: center; padding: 1rem }
  main { width: min(100%, 28rem); padding: clamp(1.4rem, 6vw, 2.5rem); background: white;
    border: 1px solid #dce2dc; border-radius: 1.5rem; box-shadow: 0 1rem 3rem #252e2809 }
  header { display: flex; align-items: center; gap: .6rem; font-size: 1.1rem; font-weight: 650 }
  svg { fill: #45634b }
  h1 { font-size: 1.75rem; line-height: 1.2; letter-spacing: -.04em; margin: 1.8rem 0 1rem }
  p { color: #4a594e; margin: 0 0 1.5rem }
  ul { padding-left: 1.2rem; margin-bottom: 1.5rem }
  li + li { margin-top: .5rem }
  button { width: 100%; padding: .8rem; font: inherit; font-weight: 600; cursor: pointer;
    border: 0; border-radius: .8rem; background: #45634b; color: white }
  button:focus-visible { outline: 3px solid #45634b; outline-offset: 3px }
  button:disabled { opacity: .6; cursor: default }
  #deny { background: transparent; color: #45634b; margin-top: .5rem }
  #status { font-size: .9rem; overflow-wrap: anywhere }
</style>
</head>
<body>
<main>
  <header><svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true">
    <rect width="11" height="11" rx="3"/><rect x="13" width="11" height="11" rx="3" opacity=".6"/>
    <rect y="13" width="11" height="11" rx="3" opacity=".4"/><rect x="13" y="13" width="11" height="11" rx="3"/>
  </svg>Daily Karte</header>
  <h1>${login ? 'Sign in to connect to ChatGPT.' : consent}</h1>
  ${description}
  <p id="status" role="status">Sign-in is loading. If this message stays here, reload the page.</p>
  <button id="allow" disabled>${login ? 'Continue with Google' : button}</button>
  <button id="deny" disabled>Cancel</button>
</main>
<script nonce="${nonce}" type="module">
  const login = ${login};
  const projectId = '${projectId}';
  const status = document.getElementById('status');
  const allow = document.getElementById('allow');
  const deny = document.getElementById('deny');
  const failed = 'The connection could not be completed. Restart the connection in ChatGPT.';
  function busy(value) {
    allow.disabled = deny.disabled = value;
  }
  async function start() {
    const [app, sdk, response] = await Promise.all([
      import('${sdk}/firebase-app.js'),
      import('${sdk}/firebase-auth.js'),
      fetch('/firebase-config', { redirect: 'error', cache: 'no-store' }),
    ]);
    if (!response.ok) throw new Error();
    const config = await response.json();
    if (config.projectId !== projectId || config.authDomain !== projectId + '.firebaseapp.com') throw new Error();
    const auth = sdk.initializeAuth(app.initializeApp(config, 'sample-connection'), {
      persistence: sdk.browserSessionPersistence, popupRedirectResolver: sdk.browserPopupRedirectResolver,
    });
    await auth.authStateReady();
    if (login) await sdk.signOut(auth);
    await sdk.setPersistence(auth, sdk.inMemoryPersistence);
    const account = auth.currentUser;
    if (!login && !account) throw new Error();
    status.textContent = login ? 'You will choose an account and review access before connecting.'
      : 'You are signed in as ' + (account.email || 'a Google user') + '.';
    const provider = new sdk.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    async function decide(decision) {
      busy(true);
      if (login && decision === 'deny') {
        status.textContent = 'You cancelled sign-in. You can close this window.';
        return;
      }
      try {
        const user = login ? (await sdk.signInWithPopup(auth, provider)).user : account;
        const result = await fetch(location.pathname, {
          method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await user.getIdToken() },
          body: JSON.stringify({ decision }),
        });
        if (!result.ok) throw new Error();
        const { continueTo } = await result.json();
        const next = new URL(continueTo, location.origin);
        if (next.origin !== location.origin || next.username || next.password || next.search || next.hash
            || !/^\\/auth\\/[A-Za-z0-9_-]+$/.test(next.pathname)) throw new Error();
        if (login) await sdk.setPersistence(auth, sdk.browserSessionPersistence);
        else await sdk.signOut(auth);
        location.replace(next.href);
      } catch {
        status.textContent = failed;
        await sdk.signOut(auth).catch(() => {});
      }
    }
    allow.onclick = () => decide('allow');
    deny.onclick = () => decide('deny');
    busy(false);
  }
  start().catch(() => { status.textContent = failed; });
</script>
</body>
</html>`;
}
