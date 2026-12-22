import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

async function worker({ failInstall = false } = {}) {
  const source = await readFile(new URL('../dist/sw.js', import.meta.url), 'utf8');
  const activeCache = source.match(/const CACHE_NAME = '([^']+)'/)[1];
  const handlers = new Map();
  const cached = new Map();
  const fetched = [];
  const deleted = [];
  let claimed = false;
  let skipped = false;
  let installed = [];
  const cache = {
    async addAll(requests) {
      if (failInstall) throw new Error('An app file could not be downloaded.');
      installed = requests;
      for (const request of requests) cached.set(request.url, new Response(request.url));
    },
    async match(url) { return cached.get(url)?.clone(); },
  };
  const context = vm.createContext({
    URL, Request,
    fetch: async request => { fetched.push(request.url); return new Response('The network responded.'); },
    caches: {
      open: async () => cache,
      keys: async () => ['another-app-cache', 'daily-karte-shell-old', activeCache],
      delete: async name => { deleted.push(name); },
    },
    self: {
      location: { href: 'https://example.com/app/sw.js' },
      addEventListener: (type, handler) => handlers.set(type, handler),
      skipWaiting: async () => { skipped = true; },
      clients: { claim: async () => { claimed = true; } },
    },
  });
  vm.runInContext(source, context);
  const dispatch = async (type, details = {}) => {
    let completion;
    let response;
    handlers.get(type)({ ...details, waitUntil(value) { completion = value; }, respondWith(value) { response = value; } });
    await completion;
    return response;
  };
  return { dispatch, cached, fetched, deleted, installed: () => installed, claimed: () => claimed, skipped: () => skipped };
}

test('The offline shell installs fully and serves navigation and revisioned modules from the same cache.', async () => {
  const app = await worker();
  await app.dispatch('install');
  assert.equal(app.skipped(), false);
  for (const request of app.installed()) {
    assert.equal(request.cache, 'reload');
    assert.equal(new URL(request.url).origin, 'https://example.com');
    const name = new URL(request.url).pathname.slice('/app/'.length);
    if (name) await readFile(new URL(`../dist/${name}`, import.meta.url));
  }
  for (const file of ['?pwa=1', 'index.html', 'app.js?v=new', 'habits.js', 'recording.js', 'model.js', 'pwa.js', 'styles.css?v=new']) {
    const response = await app.dispatch('fetch', { request: new Request(`https://example.com/app/${file}`) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /^https:\/\/example.com\/app\//);
  }
  assert.equal(app.fetched.length, 0);
});

test('Account endpoints, external SDKs, unrelated pages, and writes bypass the app cache.', async () => {
  const app = await worker();
  await app.dispatch('install');
  for (const request of [
    new Request('https://example.com/__/firebase/init.json'),
    new Request('https://example.com/app/account-data.json'),
    new Request('https://firestore.googleapis.com/v1/accounts'),
    new Request('https://www.gstatic.com/firebasejs/13.2.0/firebase-auth.js'),
    new Request('https://example.com/app/app.js', { method: 'POST' }),
  ]) assert.equal(await app.dispatch('fetch', { request }), undefined);
  assert.equal(app.fetched.length, 0);
});

test('A missing cache entry falls back to the network without caching the response.', async () => {
  const app = await worker();
  const response = await app.dispatch('fetch', { request: new Request('https://example.com/app/app.js') });
  assert.equal(await response.text(), 'The network responded.');
  assert.deepEqual(app.fetched, ['https://example.com/app/app.js']);
  assert.equal(app.cached.size, 0);
});

test('A failed download rejects installation and cannot activate a partial new version.', async () => {
  const app = await worker({ failInstall: true });
  await assert.rejects(app.dispatch('install'), /could not be downloaded/);
  assert.equal(app.skipped(), false);
  assert.equal(app.claimed(), false);
});

test('Activation cleans only this app shell and an explicit update message skips waiting.', async () => {
  const app = await worker();
  await app.dispatch('activate');
  assert.deepEqual(app.deleted, ['daily-karte-shell-old']);
  assert.equal(app.claimed(), true);
  await app.dispatch('message', { data: { type: 'OTHER_MESSAGE' } });
  assert.equal(app.skipped(), false);
  await app.dispatch('message', { data: { type: 'ACTIVATE_UPDATE' } });
  assert.equal(app.skipped(), true);
});

async function readIcon(path, size, colorType) {
  const png = await readFile(new URL('../' + path, import.meta.url));
  assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a', path);
  assert.equal(png.readUInt32BE(16), size, path);
  assert.equal(png.readUInt32BE(20), size, path);
  assert.equal(png[25], colorType, path); // PNG IHDR: 2 = opaque RGB, 6 = RGBA.
  return png;
}

test('Launchers apply their own mask to opaque artwork, separate from rounded fallback icons.', async () => {
  const manifest = JSON.parse(await readFile(new URL('../dist/manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.id, './');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.start_url, './#today');
  assert.equal(manifest.background_color, '#ffffff');
  assert.equal(manifest.theme_color, '#ffffff');
  const app = await worker();
  await app.dispatch('install');
  for (const [size, purpose] of [[192, 'any'], [512, 'any'], [1024, 'maskable']]) {
    const icon = manifest.icons.find(item => item.sizes === size + 'x' + size && item.purpose === purpose);
    assert.ok(icon, 'missing ' + size + 'px ' + purpose + ' icon');
    assert.equal(icon.type, 'image/png');
    await readIcon('dist/' + icon.src, size, purpose === 'maskable' ? 2 : 6);
    assert.ok(app.cached.has('https://example.com/app/' + icon.src));
  }
  const html = await readFile(new URL('../dist/index.html', import.meta.url), 'utf8');
  const touch = html.match(/rel="apple-touch-icon" href="(apple-touch-icon\.png\?v=[^"]+)" sizes="180x180"/)?.[1];
  assert.ok(touch, 'missing the revisioned Apple touch PNG link');
  const request = new Request('https://example.com/app/' + touch);
  const response = await app.dispatch('fetch', { request });
  assert.equal(await response.text(), 'https://example.com/app/apple-touch-icon.png');
  assert.equal(app.fetched.length, 0);
  await readIcon('dist/apple-touch-icon.png', 180, 2);
});

test('The dark installer, its launch document and all icon fallbacks agree offline.', async () => {
  const html = await readFile(new URL('../dist/index.html', import.meta.url), 'utf8');
  const dark = await readFile(new URL('../dist/install-dark.html', import.meta.url), 'utf8');
  const touch = dark.match(/rel="apple-touch-icon" href="(apple-touch-icon-dark\.png\?v=[^"]+)" sizes="180x180"/)?.[1];
  assert.ok(touch);
  const omitInstallLinks = text => text.replace(/^  <link rel="(?:icon|apple-touch-icon|manifest)" .*\n/gm, '');
  assert.equal(omitInstallLinks(dark), omitInstallLinks(html));
  assert.deepEqual([...dark.matchAll(/rel="icon" href="([^"]+)"/g)].map(match => match[1]), ['icon-dark-192.png']);
  assert.match(dark, /rel="manifest" href="manifest-dark\.webmanifest"/);
  const light = JSON.parse(await readFile(new URL('../dist/manifest.webmanifest', import.meta.url), 'utf8'));
  const manifest = JSON.parse(await readFile(new URL('../dist/manifest-dark.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.id, light.id);
  assert.equal(manifest.scope, light.scope);
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, './install-dark.html#today');
  assert.equal(manifest.background_color, '#141414');
  assert.equal(manifest.theme_color, '#141414');
  const app = await worker();
  await app.dispatch('install');
  const root = 'https://example.com/app/';
  const launch = new URL(manifest.start_url, root);
  assert.equal(launch.pathname, '/app/install-dark.html');
  assert.equal(manifest.icons.length, light.icons.length);
  for (const [index, icon] of manifest.icons.entries()) {
    const size = parseInt(icon.sizes, 10);
    assert.deepEqual(icon, { ...light.icons[index], src: 'icon-dark-' + size + '.png' });
    await readIcon('dist/' + icon.src, size, 2);
  }
  const darkPng = await readIcon('dist/apple-touch-icon-dark.png', 180, 2);
  assert.ok(!darkPng.equals(await readIcon('dist/apple-touch-icon.png', 180, 2)));
  for (const file of [manifest.start_url, 'manifest-dark.webmanifest', touch, ...manifest.icons.map(icon => icon.src)]) {
    const url = new URL(file, root);
    const response = await app.dispatch('fetch', { request: new Request(url) });
    assert.equal(await response.text(), url.origin + url.pathname);
  }
  assert.equal(app.fetched.length, 0);
});

test('The browser and in-app icon use the system appearance.', async () => {
  const svg = await readFile(new URL('../dist/favicon.svg', import.meta.url), 'utf8');
  const html = await readFile(new URL('../dist/index.html', import.meta.url), 'utf8');
  assert.match(svg, /prefers-color-scheme:\s*dark/);
  assert.equal(svg.match(/<rect [^>]+width="16" height="16" rx="4"\/>/g)?.length, 4);
  assert.equal(svg.match(/<path\b/g)?.length, 1, 'only the rounded outer silhouette needs a path');
  assert.match(html, /rel="icon" href="favicon\.svg\?v=[^"]+" type="image\/svg\+xml"/);
  assert.match(html, /rel="icon" href="favicon-dark\.svg\?v=[^"]+"[^>]+media="\(prefers-color-scheme: dark\)"/);
  assert.match(html, /<source media="\(prefers-color-scheme: dark\)" srcset="favicon-dark\.svg\?v=[^"]+">/);
  assert.match(html, /<img src="favicon\.svg\?v=[^"]+"[^>]+alt="">/);
  const dark = await readFile(new URL('../dist/favicon-dark.svg', import.meta.url), 'utf8');
  assert.doesNotMatch(dark, /@media/);
  assert.match(dark, /#background\s+\{ fill: #141414; \}/);
  assert.match(dark, /#tiles\s+\{ fill: #ffffff; \}/);
  assert.deepEqual(dark.match(/<rect [^>]+width="16" height="16" rx="4"\/>/g), svg.match(/<rect [^>]+width="16" height="16" rx="4"\/>/g));
});
