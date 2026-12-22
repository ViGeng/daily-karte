import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { test } from 'node:test';

const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
const ignore = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8');
const runtime = [
  'src/hosted.ts',
  'src/owner.ts',
  'src/access/links.ts',
  'src/access/grants.ts',
  'src/access/review-page.ts',
  'src/policy/captures.ts',
  'src/policy/drafts.ts',
  'src/policy/reports.ts',
  'src/policy/quota.ts',
  'package.json',
  'src/application.ts',
  'src/chatgpt.ts',
  'src/access/authorization.ts',
  'src/access/signin.ts',
  'src/contracts.ts',
  'src/http.ts',
  'src/main.ts',
  'src/mcp.ts',
  'src/staging.ts',
  'src/access/index.ts',
  'src/access/resource.ts',
  'src/domain/index.ts',
  'src/policy/index.ts',
  'src/store/index.ts',
];

test('The build context accepts only the runtime inventory and npm lockfile.', () => {
  const [first, ...exceptions] = ignore.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
  assert.equal(first, '**');
  assert.deepEqual(exceptions.sort(), [...runtime, 'package-lock.json'].map(path => '!' + path).sort());
});

test('The final stage preserves module paths and imports only installed dependencies.', () => {
  const [, stage] = dockerfile.split(/^FROM base AS runtime$/m);
  assert.ok(stage);
  assert.doesNotMatch(dockerfile, /^\s*ADD\b/im);
  const files: string[] = [];
  for (const line of stage.split(/\r?\n/).filter(line => /^\s*COPY\b/i.test(line))) {
    if (line === 'COPY --from=dependencies /app/node_modules ./node_modules') continue;
    const sources = line.trim().split(/\s+/).slice(1);
    const destination = sources.pop();
    assert.ok(destination);
    for (const source of sources) {
      assert.equal(posix.join(destination, posix.basename(source)), source);
      files.push(source);
    }
  }
  assert.deepEqual(files.sort(), [...runtime].sort());
  assert.match(stage, /^COPY --from=dependencies \/app\/node_modules \.\/node_modules$/m);
});

test('The image pins Node 24, installs locked production packages and starts Node directly as node.', () => {
  assert.match(dockerfile, /^FROM node:24-bookworm-slim@sha256:[a-f0-9]{64} AS base$/m);
  assert.match(dockerfile, /^COPY package.json package-lock.json \.\/\r?\nRUN npm ci --omit=dev --ignore-scripts\b/m);
  assert.match(dockerfile, /^ENV NODE_ENV=production$/m);
  assert.match(dockerfile, /USER node\s+STOPSIGNAL SIGTERM\s+ENTRYPOINT \[\]\s+CMD \["node", "src\/main.ts"\]\s*$/);
});
