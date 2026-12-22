import { DEFAULT_CARDS } from 'daily-karte';
import { scopes, type Approvals } from './contracts.ts';
import { terminalReview } from './review.ts';
import { createHttpServer } from './http.ts';
import { MemoryJournal } from './store/index.ts';

export function demoServer(approvals?: Approvals) {
  const uid = 'synthetic-reader';
  return createHttpServer({
    approvals,
    identity: { verify: async () => ({ uid, clientId: 'demo', scopes: Object.values(scopes) }) },
    journal: new MemoryJournal({ [uid]: { cards: DEFAULT_CARDS, entries: [] } }),
  });
}

if (import.meta.main) {
  const interactive = process.argv.includes('--review');
  if (interactive && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    console.error('Interactive review requires a local terminal.');
    process.exit(1);
  }
  const review = interactive ? terminalReview(process.stdin, process.stdout) : undefined;
  const server = demoServer(review);
  server.listen(8787, '127.0.0.1', () => {
    console.log('The synthetic journal is listening at http://127.0.0.1:8787/mcp.');
  });
  const stop = () => {
    review?.close();
    server.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
