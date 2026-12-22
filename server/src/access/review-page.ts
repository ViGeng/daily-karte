import { sdk, signInPolicy } from './signin.ts';

export function reviewPage(projectId: string, nonce: string) {
  const policy = signInPolicy(projectId, nonce);
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Review a monthly report · Daily Karte</title>
<style nonce="${nonce}">
  * { box-sizing: border-box }
  body { margin: 0; background: #f6f7f5; color: #252e28; font: 1rem/1.5 system-ui, sans-serif;
    display: grid; min-height: 100svh; place-items: center; padding: 1rem }
  main { width: min(100%, 31rem); padding: clamp(1.25rem, 6vw, 2.25rem); background: white;
    border: 1px solid #dce2dc; border-radius: 1.5rem; box-shadow: 0 1rem 3rem #252e2809; overflow-wrap: anywhere }
  header { display: flex; align-items: center; gap: .6rem; font-size: 1.1rem; font-weight: 650 }
  svg { fill: #45634b }
  h1 { font-size: 1.75rem; line-height: 1.2; letter-spacing: -.04em; margin: 1.5rem 0 .75rem }
  p { color: #4a594e; margin: 0 0 1rem }
  dl { margin: 0 0 1.25rem; padding: 1rem; border-radius: .9rem; background: #f3f6f2 }
  dt, #account { font-size: .86rem; color: #4a594e }
  dd { margin: 0; font-weight: 580; font-variant-numeric: tabular-nums; white-space: pre-wrap; unicode-bidi: plaintext }
  dl > div + div, dd + dt { margin-top: .55rem }
  #meta { border-top: 1px solid #dce2dc; padding-top: .55rem; font-size: .9rem }
  #client { font-weight: 450; font-size: .95rem }
  button { width: 100%; padding: .8rem; font: inherit; font-weight: 600; cursor: pointer;
    border: 0; border-radius: .8rem; background: #45634b; color: white }
  button:focus-visible { outline: 3px solid #45634b; outline-offset: 3px }
  button:disabled { opacity: .6; cursor: default }
  #deny { background: white; color: #803327; border: 1px solid #dbc8c4; margin-top: .5rem }
  #session:not([hidden]) { display: flex; gap: .75rem; align-items: center; justify-content: space-between }
  #switch { width: auto; padding: .7rem 0; background: transparent; color: #45634b; text-decoration: underline;
    white-space: nowrap; font-size: .9rem }
  @media (max-width: 32rem) {
    body { padding: .5rem }
    main { padding: 1rem }
    h1 { margin-top: .6rem; font-size: 1.5rem }
    dl { padding: .8rem; margin-bottom: 1rem }
  }
</style>
</head>
<body>
<main>
  <header><svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true">
    <rect width="11" height="11" rx="3"/><rect x="13" width="11" height="11" rx="3" opacity=".6"/>
    <rect y="13" width="11" height="11" rx="3" opacity=".4"/><rect x="13" y="13" width="11" height="11" rx="3"/>
  </svg>Daily Karte</header>
  <div id="session" hidden><span id="account"></span><button id="switch">Sign out</button></div>
  <h1 id="title">Review a monthly report</h1>
  <p id="status" role="status">Sign-in is loading. If this message stays here, reload the page.</p>
  <button id="login" disabled>Continue with Google</button>
  <section id="request" hidden>
    <dl>
      <div><dt>Dates in Berlin</dt><dd id="dates"></dd></div>
      <div id="meta">
        <dt>Requested by</dt><dd id="client"></dd>
        <dt>Request expires</dt><dd id="expiry"></dd>
      </div>
    </dl>
    <button id="allow" disabled>Allow once</button>
    <button id="deny" disabled>Deny</button>
  </section>
  <button id="refresh" hidden>Check for a new request</button>
</main>
<script nonce="${nonce}" type="module">
  const el = id => document.getElementById(id);
  const status = el('status');
  const login = el('login');
  const refresh = el('refresh');
  const request = el('request');
  const options = { cache: 'no-store', credentials: 'omit', redirect: 'error' };
  const failed = 'We could not verify your account. Reload this page and try again.';

  async function start() {
    const [app, sdk, response] = await Promise.all([
      import('${sdk}/firebase-app.js'),
      import('${sdk}/firebase-auth.js'),
      fetch('/firebase-config', options),
    ]);
    if (!response.ok) throw new Error();
    const config = await response.json();
    if (config.projectId !== '${projectId}' || config.authDomain !== '${projectId}.firebaseapp.com') throw new Error();
    const auth = sdk.initializeAuth(app.initializeApp(config, 'owner-review'), {
      persistence: sdk.inMemoryPersistence, popupRedirectResolver: sdk.browserPopupRedirectResolver,
    });
    const provider = new sdk.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    let timer;
    let current;

    function clear(message) {
      clearTimeout(timer);
      current = undefined;
      request.hidden = el('allow').disabled = el('deny').disabled = true;
      refresh.hidden = false;
      status.textContent = message;
      el('title').textContent = 'Review a monthly report';
      for (const id of ['dates', 'client', 'expiry']) {
        el(id).textContent = '';
      }
    }

    async function send(path, decision) {
      const headers = { Authorization: 'Bearer ' + await auth.currentUser.getIdToken() };
      if (decision) headers['Content-Type'] = 'application/json';
      return fetch(path, { ...options, headers, method: decision ? 'POST' : 'GET',
        body: decision ? JSON.stringify(decision) : undefined, signal: AbortSignal.timeout(10000) });
    }

    const berlin = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Berlin', timeZoneName: 'short',
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });

    function show(item) {
      if (item.action !== undefined || item.period !== 'month') throw new Error();
      el('title').textContent = 'Share this monthly report?';
      status.textContent = 'This shares daily counts and total minutes once. Individual entries and notes stay private.';
      el('dates').textContent = item.from + ' through ' + item.through;
      el('client').textContent = item.clientId;
      el('expiry').textContent = berlin.format(item.expiresAt);
    }

    const expired = 'This request is no longer available. Check your chat before trying again.';
    async function check(remaining = 30) {
      refresh.hidden = true;
      try {
        const response = await send('/review/pending');
        if (response.status === 401) return clear(failed);
        if (!response.ok) throw new Error();
        const { pending } = await response.json();
        if (!pending.length) {
          if (!remaining) return clear('No request is waiting for approval.');
          status.textContent = 'Waiting for a request. Keep this page open while you ask ChatGPT for a monthly report.';
          timer = setTimeout(() => check(remaining - 1), 3000);
          return;
        }
        if (pending.length !== 1) throw new Error();
        const [item] = pending;
        const delay = item.expiresAt - Date.now();
        if (!(delay > 0)) return clear(expired);
        show(item);
        // Stop polling so a new request cannot replace the one under review.
        current = item;
        request.hidden = el('allow').disabled = el('deny').disabled = false;
        timer = setTimeout(() => clear(expired), delay);
      } catch {
        clear('We could not check your requests. Please try again.');
      }
    }

    async function decide(decision) {
      if (!current) return;
      if (current.expiresAt <= Date.now()) return clear(expired);
      const id = current.id;
      current = undefined;
      clearTimeout(timer);
      el('allow').disabled = el('deny').disabled = true;
      status.textContent = 'Sending your decision…';
      try {
        const response = await send('/review/decision', { id, decision });
        if (response.status === 409) return clear(expired);
        if (response.status === 401) return clear(failed);
        if (response.status !== 204) throw new Error();
        clear(decision === 'allow' ? 'You approved this request once. Check your chat for the result.' : 'You denied this request.');
      } catch {
        clear('We could not confirm your decision. Check your chat before trying again.');
      }
    }

    el('allow').onclick = () => decide('allow');
    el('deny').onclick = () => decide('deny');
    refresh.onclick = () => check();
    el('switch').onclick = () => location.reload();
    login.onclick = async () => {
      login.disabled = true;
      try {
        const { user } = await sdk.signInWithPopup(auth, provider);
        el('account').textContent = user.email || 'Google account';
        login.hidden = true;
        el('session').hidden = false;
        status.textContent = 'Checking for a request…';
        await check();
      } catch {
        status.textContent = 'Sign-in did not finish. Choose your account to try again.';
        login.disabled = false;
      }
    };
    status.textContent = 'Use the same Google account that you connected to ChatGPT.';
    login.disabled = false;
  }
  start().catch(() => { status.textContent = failed; });
</script>
</body>
</html>`;
  return { html, policy };
}
