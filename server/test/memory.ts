import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { createEntry, type Card } from 'daily-karte';

const flags = process.argv.slice(process.send ? 3 : 2);
const { values } = parseArgs({
  args: flags, options: { writes: { type: 'boolean', default: false }, concurrency: { type: 'string', default: '8' } },
});
assert.ok(['1', '2', '8'].includes(values.concurrency), 'Concurrency must be 1, 2 or 8.');
const concurrency = Number(values.concurrency);
const writes = values.writes;
const runId = process.send ? process.argv[2] : 'memory-' + randomUUID();
const accounts = Array.from({ length: writes ? 8 : 1 }, (_, i) => runId + '-' + i);
const date = '2026-09-01';
const now = Date.parse(date + 'T12:00:00Z');
const records = 400;
const initialRecords = writes ? records - 1 : records;
const noteLength = 500;
const rounds = writes ? 1 : 3;
const report = { date, period: 'week' };
const projectId = 'demo-daily-karte';
const card: Card = { id: 'coffee', name: 'Coffee', icon: 'coffee', color: 'rose', duration: 1 };
const host = process.env.FIRESTORE_EMULATOR_HOST;
if (host !== undefined) {
  const match = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(host);
  assert.ok(match && Number(match[1]) <= 65535, 'The emulator must use 127.0.0.1 and a valid port.');
}

function entries() {
  return Array.from({ length: initialRecords }, (_, i) => createEntry(card, {
    now, end: now - i * 60_000, note: String(i).padEnd(noteLength, '测'),
  }));
}

async function emulator() {
  assert.ok(host);
  const { Firestore } = await import('@google-cloud/firestore');
  return new Firestore({ projectId, host, ssl: false });
}

// The controller seeds and removes only its own documents, outside the measured process.
async function withEmulator() {
  const response = await fetch('http://' + host, { redirect: 'error', signal: AbortSignal.timeout(2_000) });
  await response.body?.cancel();
  const db = await emulator();
  const users = accounts.map(uid => db.collection('users').doc(uid));
  try {
    for (const user of users) {
      const seed = db.batch().create(user.collection('cards').doc(card.id), card);
      for (const entry of entries()) seed.create(user.collection('entries').doc(entry.id), entry);
      await seed.commit();
    }
    await measure();
  } finally {
    try {
      // The write creates a new entry ID and a receipt under each temporary account.
      const cleanup = await Promise.allSettled(users.map(user => db.recursiveDelete(user)));
      assert.ok(cleanup.every(result => result.status === 'fulfilled'), 'The emulator cleanup failed.');
    } finally {
      await db.terminate();
    }
  }
}

async function serve() {
  const { createHttpServer } = await import('../src/http.ts');
  const { dayFor } = await import('../src/domain/index.ts');
  const { scopes } = await import('../src/contracts.ts');
  const { MemoryJournal, FirestoreJournal } = await import('../src/store/index.ts');
  const db = host ? await emulator() : null;
  const journal = db ? new FirestoreJournal(db) : new MemoryJournal(Object.fromEntries(
    accounts.map(uid => [uid, { cards: [card], entries: entries() }]),
  ));
  const allowed = writes ? [scopes.record_activity] : [scopes.list_cards, scopes.get_summary, scopes.get_period_summary];
  const server = createHttpServer({
    journal, clock: () => now,
    identity: { verify: async header => {
      const uid = accounts.find((_, index) => header === 'Fixture ' + index);
      assert.ok(uid);
      return { uid, clientId: 'probe', scopes: allowed, policy: { get_period_summary: 'allow' } };
    } },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object' && process.send);
  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 5);
  process.send(address.port);
  await once(process, 'message');
  clearInterval(sample);
  const mib = (bytes: number) => Math.round(bytes / 1024 ** 2 * 10) / 10;
  const memory = {
    baselineRssMiB: mib(baseline),
    sampledPeakRssMiB: mib(Math.max(peak, process.memoryUsage.rss())),
    processMaxRssMiB: mib(process.resourceUsage().maxRSS * 1024),
  };
  // The verification reads happen after the high-water mark has been captured.
  if (writes) {
    for (const uid of accounts) {
      assert.deepEqual(await journal.summary(uid, dayFor(date)), { count: records, totalMinutes: initialRecords });
    }
  }
  process.send(memory);
  server.closeAllConnections();
  server.close();
  await db?.terminate();
}

async function batchOfEight(call: (i: number) => Promise<void>) {
  for (let i = 0; i < 8; i += concurrency) {
    await Promise.all(Array.from({ length: concurrency }, (_, j) => call(i + j)));
  }
}

async function measure() {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const clients = accounts.map(() => new Client({ name: 'daily-karte-memory', version: '1' }));
  const child = fork(new URL(import.meta.url), [runId, ...flags], {
    timeout: 20_000, env: { TZ: 'Europe/Berlin', FIRESTORE_EMULATOR_HOST: host },
  });
  const stop = new AbortController();
  child.once('exit', () => stop.abort());
  const message = () => once(child, 'message', { signal: stop.signal });
  try {
    const [port] = await message();
    const url = new URL('http://127.0.0.1:' + port + '/mcp');
    for (const [i, client] of clients.entries()) {
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: 'Fixture ' + i } },
      }));
    }
    const queries = writes ? [
      { name: 'record_activity', arguments: {
        operationId: 'probe-write', cardId: card.id, durationMinutes: null, note: '测'.repeat(noteLength),
      } },
    ] : [
      { name: 'list_cards', arguments: {} },
      { name: 'get_summary', arguments: { date } },
      { name: 'get_period_summary', arguments: report },
    ];
    for (let round = 0; round < rounds; round++) {
      for (const query of queries) {
        await batchOfEight(async i => {
          const client = clients[writes ? i : 0];
          const result = await client.callTool(query);
          const data = result.structuredContent;
          assert.ok(!result.isError && data && typeof data === 'object', query.name + ' failed.');
          if (query.name === 'list_cards') assert.ok('cards' in data && Array.isArray(data.cards) && data.cards.length === 1);
          if (query.name === 'get_summary') assert.deepEqual(data, { count: records, totalMinutes: records });
          if (query.name === 'get_period_summary') {
            assert.ok('days' in data && Array.isArray(data.days) && data.days.length === 7);
            assert.ok('count' in data && data.count === records);
          }
          if (query.name === 'record_activity') {
            assert.ok('entryId' in data && typeof data.entryId === 'string' && 'merged' in data && data.merged === false);
          }
        });
      }
    }
    const result = message();
    child.send('finish');
    const [memory] = await result;
    console.log(JSON.stringify({
      environment: 'Local Node server process only', node: process.version, platform: process.platform, arch: process.arch,
      store: host ? 'Firestore emulator' : 'MemoryJournal', mode: writes ? 'writes' : 'reads',
      accounts: accounts.length, initialRecords, records, noteLength, concurrency, rounds,
      calls: queries.length * 8 * rounds, ...memory,
    }, null, 2));
  } finally {
    child.kill();
    await Promise.all(clients.map(client => client.close()));
  }
}

if (process.send) {
  process.once('disconnect', () => process.exit());
  await serve();
} else {
  setTimeout(() => {
    console.error('The probe exceeded its 30-second limit. Emulator cleanup may be incomplete.');
    process.exit(1);
  }, 30_000).unref();
  if (host) await withEmulator();
  else await measure();
}
