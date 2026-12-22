import { once } from 'node:events';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const { demoServer } = await import('../src/demo.ts');
const server = demoServer();
const client = new Client({ name: 'daily-karte-local-timing', version: '1' });
const rounded = (ms: number) => Math.round(ms * 10) / 10;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Loopback listener unavailable.');
  const ready = performance.now();
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + address.port + '/mcp')));
  const connected = performance.now();
  const times = [];
  for (let i = 0; i < 6; i++) {
    const start = performance.now();
    const result = await client.callTool({ name: 'list_cards', arguments: {} });
    const data = result.structuredContent;
    if (result.isError || !data || typeof data !== 'object' || !('cards' in data) || !Array.isArray(data.cards)) {
      throw new Error('Card lookup failed.');
    }
    times.push(rounded(performance.now() - start));
  }
  console.log(JSON.stringify({
    environment: 'Local loopback, synthetic memory store, client and server in one process',
    processToListeningMs: rounded(ready),
    connectMs: rounded(connected - ready),
    firstCallMs: times[0], warmCallsMs: times.slice(1),
  }, null, 2));
} finally {
  await client.close();
  server.close();
  server.closeAllConnections();
}
