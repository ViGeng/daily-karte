import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dateKey, DEFAULT_CARDS } from '../dist/model.js';

test('Review preserves its layout, recording works before authentication, and sign-out clears instant startup.', async () => {
  let cloud;
  let finishSignIn;
  const writes = [];
  const cached = new Map();
  const nodes = new Map();
  const handlers = new Map();
  const windowHandlers = new Map();
  let formatterCount = 0;
  let contentWrites = 0;
  const element = selector => {
    if (!nodes.has(selector)) {
      const events = new Map();
      let markup = '';
      nodes.set(selector, {
        id: selector.startsWith('#') ? selector.slice(1) : '',
        dataset: {}, hidden: false, open: false, textContent: '',
        get innerHTML() { return markup; },
        set innerHTML(value) { markup = value; if (selector === '#view-content') contentWrites += 1; },
        classList: { toggle() {} },
        setAttribute() {},
        replaceChildren() { this.innerHTML = ''; },
        addEventListener(type, callback) { events.set(type, callback); },
        dispatch(type) { events.get(type)?.(); },
        querySelector() { return null; },
        showModal() { this.open = true; },
        close() { this.open = false; events.get('close')?.(); },
        focus() {},
        getClientRects() { return [{}]; },
        closest(selector) { return selector === 'button' ? this : null; },
      });
    }
    return nodes.get(selector);
  };
  const document = {
    body: element('body'), activeElement: element('body'),
    hidden: false,
    querySelector: selector => selector === '.heatmap-scroll' ? null : element(selector),
    querySelectorAll: selector => [element(selector)],
    addEventListener(type, callback) { handlers.set(type, callback); },
  };
  const globals = {
    document,
    location: { hash: '#insights', hostname: '127.0.0.1' },
    navigator: { onLine: true },
    history: { replaceState(_state, _title, url) { globals.location.hash = url; } },
    window: { addEventListener(type, callback) { windowHandlers.set(type, callback); }, scrollTo() {} },
    Intl: { DateTimeFormat: new Proxy(Intl.DateTimeFormat, { construct(target, args) { formatterCount += 1; return new target(...args); } }) },
    requestAnimationFrame(callback) { callback(); },
    CSS: { escape: value => value },
    localStorage: { getItem: key => cached.get(key) ?? null, setItem: (key, value) => cached.set(key, value) },
    __dailyKarteTestCloud(callbacks) {
      cloud = callbacks;
      return {
        writeChanges: changes => new Promise(resolve => writes.push({ changes, resolve })),
        signIn: () => new Promise(resolve => { finishSignIn = resolve; }),
        signOut: async () => callbacks.onAuth(null),
        stop() {},
      };
    },
  };
  const previous = new Map(Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url === new URL('../dist/cloud.js', import.meta.url).href) {
        return { format: 'module', shortCircuit: true, source: 'export async function connectCloud(callbacks) { return globalThis.__dailyKarteTestCloud(callbacks); }' };
      }
      return nextLoad(url, context);
    },
  });
  try {
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    await import('../dist/app.js');
    assert.equal(element('#workspace').hidden, true);
    const click = dataset => handlers.get('click')({ target: { dataset, closest() { return this; } } });
    const saveHabits = (...ids) => {
      click({ action: 'edit-habits' });
      assert.equal(element('#editor').open, true);
      assert.match(element('#editor-content').innerHTML, /type="checkbox" name="habit"/);
      handlers.get('submit')({
        target: { id: 'habit-form', querySelectorAll: () => ids.map(value => ({ value })) },
        preventDefault() {},
      });
      assert.equal(element('#editor').open, false);
    };
    click({ action: 'guest-entry' });
    assert.equal(element('#login-screen').hidden, true);
    assert.equal(element('#workspace').hidden, false);
    assert.match(element('#account-strip').innerHTML, /Guest session/);
    assert.equal(element('#breadcrumb').textContent, 'Your day');
    assert.match(element('#view-content').innerHTML, /class="quick-card"/);
    click({ view: 'insights' });
    const assertReview = () => {
      const markup = element('#view-content').innerHTML;
      assert.match(markup, /Yearly activity heatmap/);
      assert.match(markup, /Weekly activity blocks/);
      assert.ok(markup.indexOf('Yearly activity heatmap') < markup.indexOf('Weekly activity blocks'));
      assert.doesNotMatch(markup, /review-tabs|week-calendar|calendar-hours/);
      const weekTable = markup.match(/<table class="week-table".*?<\/table>/s)[0];
      assert.equal((weekTable.match(/scope="col"/g) || []).length, 8);
      const range = markup.match(/data-start-slot="(\d+)" data-end-slot="(\d+)"/);
      assert.ok(range);
      const spans = [...markup.matchAll(/<td rowspan="(\d+)"><button class="week-slot /g)].map(match => Number(match[1]));
      assert.equal(spans.reduce((sum, span) => sum + span, 0), 7 * (Number(range[2]) - Number(range[1])));
      assert.match(markup, /Activity time distribution/);
      assert.ok(markup.indexOf('Weekly activity blocks') < markup.indexOf('Activity time distribution'));
      return markup;
    };
    const initialReview = assertReview();
    assert.match(initialReview, /Choose cards/);
    saveHabits('breakfast', 'coffee', 'dinner');
    const guestReview = assertReview();
    assert.ok(guestReview.indexOf('Yearly activity heatmap') < guestReview.indexOf('Daily habits'));
    assert.ok(guestReview.indexOf('Daily habits') < guestReview.indexOf('Weekly activity blocks'));
    assert.equal((guestReview.match(/class="habit-mark is-done"/g) || []).length, 2);
    assert.equal((guestReview.match(/class="habit-mark/g) || []).length, 21);
    assert.equal([...cached.keys()].some(key => key.includes('.habits.')), false);
    click({ action: 'edit-habits' });
    assert.match(element('#editor-content').innerHTML, /value="coffee" checked/);
    element('#close-editor').dispatch('click');
    assert.equal(assertReview(), guestReview);
    const initialFormatters = formatterCount;
    const initialWrites = contentWrites;
    windowHandlers.get('hashchange')();
    assert.equal(contentWrites, initialWrites);
    assert.equal(formatterCount, initialFormatters);
    assert.match(initialReview, /class="distribution-donut"/);
    assert.match(initialReview, /class="distribution-slice /);
    assert.match(initialReview, /class="distribution-fill /);
    assert.match(initialReview, /20 min · 7.7%/);
    assert.match(initialReview, /1 record has no duration and is excluded/);
    assert.doesNotMatch(initialReview, /NaN|Infinity/);
    assert.match(initialReview, /data-start-slot="14" data-end-slot="44"/);
    assert.match(initialReview, /is-merged/);
    assert.equal((initialReview.match(/class="slot-name">Meeting<\/span>/g) || []).length, 1);
    click({ action: 'week-range' });
    const fullReview = assertReview();
    assert.match(fullReview, /data-start-slot="0" data-end-slot="48"/);
    assert.match(fullReview, /Fit activities/);
    assert.match(fullReview, /20 min · 7.7%/);
    click({ action: 'week-range' });
    assert.match(assertReview(), /data-start-slot="14" data-end-slot="44"/);
    click({ reviewShift: '-1' });
    const emptyReview = assertReview();
    assert.match(emptyReview, /There are no duration estimates for this week/);
    assert.doesNotMatch(emptyReview, /habit-mark is-done|aria-current="date"/);
    assert.doesNotMatch(emptyReview, /distribution-slice|NaN|Infinity/);
    click({ action: 'review-now' });
    assertReview();
    click({ reviewYearShift: '-1' });
    assertReview();
    const day = dateKey();
    click({ day });
    assert.match(assertReview(), /Selected day details/);
    click({ action: 'close-review-day' });
    assert.doesNotMatch(assertReview(), /Selected day details/);
    const focused = [];
    const table = {
      dataset: { startSlot: '14', endSlot: '22' },
      querySelectorAll(selector) { return cells.filter(cell => selector.includes(`data-day="${cell.dataset.day}"`)); },
      querySelector() { return cells.find(cell => cell.tabIndex === 0); },
    };
    const makeCell = (day, start, end) => ({
      dataset: { day, slot: String(start), slotEnd: String(end) },
      disabled: false, tabIndex: -1,
      closest(selector) { return selector === '.week-slot' ? this : table; },
      focus() { focused.push(this); },
    });
    const cells = [makeCell('2026-11-04', 16, 20), makeCell('2026-11-04', 20, 22), makeCell('2026-11-05', 14, 18)];
    cells[0].tabIndex = 0;
    const press = (target, key) => handlers.get('keydown')({ target, key, preventDefault() {} });
    press(cells[0], 'ArrowDown');
    assert.equal(focused.at(-1), cells[1]);
    press(cells[1], 'ArrowUp');
    assert.equal(focused.at(-1), cells[0]);
    press(cells[0], 'ArrowRight');
    assert.equal(focused.at(-1), cells[2]);
    assert.equal(cells.filter(cell => cell.tabIndex === 0).length, 1);
    element('#demo-toggle').dispatch('click');
    assert.equal(element('#workspace').hidden, true);
    assert.equal(element('#login-screen').hidden, false);
    cloud.onAuth({ uid: 'timeline-test', displayName: 'Timeline test' });
    const remote = { cards: DEFAULT_CARDS.map(card => ({ ...card })), entries: [] };
    cloud.onData(remote);
    click({ view: 'insights' });
    const habitKey = 'daily-karte.v1.habits.timeline-test';
    assert.match(assertReview(), /Choose cards/);
    cached.set(habitKey, '{bad JSON');
    windowHandlers.get('storage')({ key: habitKey });
    assert.match(assertReview(), /Choose cards/);
    saveHabits('breakfast', 'coffee', 'removed');
    assert.deepEqual(JSON.parse(cached.get(habitKey)), ['breakfast', 'coffee']);
    assert.equal(writes.length, 0);
    assert.match(assertReview(), /0\/2 today/);
    assert.match(assertReview(), /aria-current="date"/);
    click({ view: 'today' });
    click({ record: 'breakfast' });
    const assertRecorded = () => {
      assert.match(element('#view-content').innerHTML, /class="entry-title">Breakfast<\/h3>/);
      assert.equal((element('#view-content').innerHTML.match(/class="timeline-item"/g) || []).length, 1);
      assert.match(element('#summary-strip').innerHTML, /class="summary-value ">1<\/p>/);
      assert.match(element('#summary-strip').innerHTML, /About 20 min/);
    };
    assertRecorded();
    assert.equal(writes.length, 1);
    cloud.onData(remote);
    assertRecorded();
    writes[0].resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    cloud.onData(remote);
    assertRecorded();
    const saved = writes[0].changes.entries.upsert[0];
    cloud.onData({ ...remote, entries: [saved] });
    assertRecorded();
    click({ toast: 'undo' });
    assert.doesNotMatch(element('#view-content').innerHTML, /class="timeline-item"/);
    writes[1].resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    cloud.onData({ ...remote, entries: [saved] });
    assert.doesNotMatch(element('#view-content').innerHTML, /class="timeline-item"/);

    for (const [hash, expected] of [['', 'Your day'], ['#missing', 'Your day'], ['#cards', 'Cards'], ['#today', 'Your day'], ['#insights', 'Review']]) {
      globals.location.hash = hash;
      await import(`../dist/app.js?launch=${encodeURIComponent(hash)}`);
      assert.equal(element('#breadcrumb').textContent, expected);
    }
    handlers.get('visibilitychange')();
    assert.equal(element('#breadcrumb').textContent, 'Review');
    assert.match(assertReview(), /0\/2 today/);
    globals.window.matchMedia = query => ({ matches: query === '(display-mode: standalone)', addEventListener() {} });
    for (const hash of ['#today', '#insights', '#cards', '']) {
      globals.location.hash = hash;
      await import(`../dist/app.js?standalone-launch=${encodeURIComponent(hash)}`);
      assert.equal(element('#breadcrumb').textContent, 'Your day');
    }
    click({ view: 'today' });
    assert.equal(element('#breadcrumb').textContent, 'Your day');
    click({ view: 'insights' });
    document.hidden = true;
    handlers.get('visibilitychange')();
    assert.equal(element('#breadcrumb').textContent, 'Review');
    document.hidden = false;
    handlers.get('visibilitychange')();
    assert.equal(element('#breadcrumb').textContent, 'Your day');
    assert.equal(globals.location.hash, '#today');
    click({ view: 'insights' });
    element('#editor').open = true;
    element('#editor-content').innerHTML = 'A draft survives returning to the PWA.';
    document.hidden = true;
    handlers.get('visibilitychange')();
    document.hidden = false;
    handlers.get('visibilitychange')();
    assert.equal(element('#breadcrumb').textContent, 'Review');
    assert.equal(element('#editor').open, true);
    assert.equal(element('#editor-content').innerHTML, 'A draft survives returning to the PWA.');
    element('#editor').open = false;
    windowHandlers.get('pageshow')({ persisted: true });
    assert.equal(element('#breadcrumb').textContent, 'Your day');
    delete globals.window.matchMedia;
    globals.navigator.standalone = true;
    globals.location.hash = '#insights';
    await import('../dist/app.js?restored-ios-launch');
    assert.equal(element('#breadcrumb').textContent, 'Your day');
    click({ view: 'insights' });
    document.hidden = true;
    handlers.get('visibilitychange')();
    document.hidden = false;
    handlers.get('visibilitychange')();
    assert.equal(element('#breadcrumb').textContent, 'Your day');
    delete globals.navigator.standalone;

    globals.location.hash = '';
    await import('../dist/app.js?instant-startup');
    assert.equal(element('#workspace').hidden, false);
    assert.equal(element('#login-screen').hidden, true);
    assert.equal(element('#view-content').inert, false);
    assert.equal(element('#breadcrumb').textContent, 'Your day');
    assert.match(element('#view-content').innerHTML, /class="quick-card"/);
    const previousWrites = writes.length;
    click({ record: 'coffee' });
    assert.equal(element('#breadcrumb').textContent, 'Your day');
    click({ view: 'today' });
    assert.match(element('#view-content').innerHTML, /class="entry-title">Coffee<\/h3>/);
    assert.equal(writes.length, previousWrites);
    const offline = JSON.parse(cached.get('daily-karte.v1.user.timeline-test'));
    assert.equal(offline.pending.entries.upsert.length, 1);

    cloud.onAuth(null);
    cloud.onStatus({ kind: 'signed-out', message: 'Please sign in.' });
    assert.equal(element('#workspace').hidden, false);
    assert.equal(element('#view-content').inert, false);
    assert.match(element('#account-strip').innerHTML, /Sign in to sync/);
    assert.match(element('#view-content').innerHTML, /class="entry-title">Coffee<\/h3>/);
    globals.navigator.standalone = true;
    click({ view: 'insights' });
    assert.match(assertReview(), /1\/2 today/);
    assert.equal((assertReview().match(/class="habit-mark is-done"/g) || []).length, 1);
    click({ action: 'sign-in' });
    assert.equal(typeof finishSignIn, 'function');
    document.hidden = true;
    handlers.get('visibilitychange')();
    document.hidden = false;
    handlers.get('visibilitychange')();
    assert.equal(element('#breadcrumb').textContent, 'Review');
    finishSignIn();
    await new Promise(resolve => setTimeout(resolve, 0));
    delete globals.navigator.standalone;
    click({ view: 'today' });
    element('#editor').open = true;
    element('#editor-content').innerHTML = 'An unfinished note stays here.';
    cloud.onAuth({ uid: 'timeline-test', displayName: 'Timeline test' });
    assert.equal(element('#editor').open, true);
    assert.equal(element('#editor-content').innerHTML, 'An unfinished note stays here.');
    assert.equal(writes.length, previousWrites);
    element('#editor').open = false;
    cloud.onData(remote);
    assert.equal(writes.length, previousWrites + 1);
    assert.equal(writes.at(-1).changes.entries.upsert[0].cardId, 'coffee');
    writes.at(-1).resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    click({ action: 'sign-out' });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(element('#workspace').hidden, true);
    assert.equal(cached.get('daily-karte.v1.last-account'), '');
    cloud.onAuth({ uid: 'another-account' });
    cloud.onData(remote);
    click({ view: 'insights' });
    assert.match(assertReview(), /Choose cards/);
    saveHabits('reading');
    assert.match(assertReview(), /0\/1 today/);
    saveHabits();
    assert.match(assertReview(), /Choose cards/);
    assert.deepEqual(JSON.parse(cached.get(habitKey)), ['breakfast', 'coffee']);
    click({ action: 'sign-out' });
    await new Promise(resolve => setTimeout(resolve, 0));
    await import('../dist/app.js?after-sign-out');
    assert.equal(element('#workspace').hidden, true);
    assert.equal(element('#login-screen').hidden, false);
  } finally {
    hooks.deregister();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
});
