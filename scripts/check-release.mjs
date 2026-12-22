import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const allowed = new Set([
  '.firebaserc.example', '.gitattributes', '.github/workflows/ci.yml', '.gitignore',
  'CHANGELOG.md', 'CONTRIBUTING.md', 'FIREBASE_SETUP.md', 'LICENSE', 'README.md',
  'SECURITY.md', 'THIRD_PARTY_NOTICES.md', 'eslint.config.mjs', 'firebase.json',
  'firestore.indexes.json', 'firestore.rules', 'package-lock.json', 'package.json',
  'dist/account.js', 'dist/app.js', 'dist/apple-touch-icon.png', 'dist/apple-touch-icon-dark.png', 'dist/cloud.js',
  'dist/favicon.ico', 'dist/favicon.svg', 'dist/favicon-dark.svg', 'dist/icons.js',
  'dist/index.html', 'dist/install-dark.html', 'dist/model.js', 'dist/schema.js', 'dist/site-config.js',
  'dist/styles.css', 'dist/sync-state.js', 'docs/login.jpg',
  'dist/pwa.js', 'dist/sw.js', 'dist/manifest.webmanifest', 'dist/icon-192.png', 'dist/icon-512.png',
  'web/recording.js', 'dist/recording.js', 'tests/recording.test.mjs',
  'web/habits.js', 'dist/habits.js', 'tests/habits.test.mjs',
  'tests/pwa.test.mjs', 'tests/sw.test.mjs',
  'scripts/check-release.mjs', 'scripts/serve.py', 'tests/app.test.mjs', 'tests/account.test.mjs', 'tests/cloud.test.mjs',
  'packages/core/tests/model.test.mjs', 'tests/schema.test.mjs', 'packages/core/tests/sync-state.test.mjs',
  'dist/activity-icons.js', 'dist/account-core.js', 'dist/firebase-session.js',
  'docs/npm-release.md', 'scripts/sync-core.mjs', 'scripts/check-package.mjs',
  'packages/core/package.json', 'packages/core/tsconfig.json', 'packages/core/README.md', 'packages/core/LICENSE',
  'packages/core/src/index.js', 'packages/core/src/types.ts', 'packages/core/src/model.js',
  'packages/core/src/schema.js', 'packages/core/src/activity-icons.js', 'packages/core/src/sync-state.js',
  'packages/core/src/account.js', 'packages/core/src/firebase.js',
  'scripts/build-web.mjs',
  'scripts/export-raycast.mjs',
  'scripts/check-boundaries.mjs',
  'docs/architecture.md',
  'server/.dockerignore',
  'server/Dockerfile',
  'server/README.md',
  'server/OPERATIONS.md',
  'server/eslint.config.mjs',
  'server/package-lock.json',
  'server/package.json',
  'server/tsconfig.json',
  'server/src/access/authorization.ts',
  'server/src/access/grants.ts',
  'server/src/policy/drafts.ts',
  'server/test/drafts.test.ts',
  'server/test/grants.test.ts',
  'server/test/renewal.test.ts',
  'server/src/access/firebase.ts',
  'server/src/access/signin.ts',
  'server/src/chatgpt.ts',
  'server/src/hosted.ts',
  'server/src/owner.ts',
  'server/src/access/links.ts',
  'server/src/access/review-page.ts',
  'server/src/policy/captures.ts',
  'server/src/policy/reports.ts',
  'server/src/policy/quota.ts',
  'server/test/hosted.test.ts',
  'server/test/hosted-client.ts',
  'server/test/owner-hosted.test.ts',
  'server/test/review-page.test.ts',
  'server/test/quota.test.ts',
  'server/test/production.test.ts',
  'server/src/identity.ts',
  'server/test/chatgpt.test.ts',
  'server/test/identity-client.ts',
  'server/test/identity.test.ts',
  'server/test/firebase-login.ts',
  'server/test/firebase.test.ts',
  'server/test/signin.test.ts',
  'server/src/access/index.ts',
  'server/src/access/links.ts',
  'server/src/access/resource.ts',
  'server/src/application.ts',
  'server/src/contracts.ts',
  'server/src/demo.ts',
  'server/src/domain/index.ts',
  'server/src/http.ts',
  'server/src/linked.ts',
  'server/src/main.ts',
  'server/src/mcp.ts',
  'server/src/owner.ts',
  'server/src/policy/index.ts',
  'server/src/policy/reports.ts',
  'server/src/review.ts',
  'server/src/staging.ts',
  'server/src/store/index.ts',
  'server/test/access.test.ts',
  'server/test/application.test.ts',
  'server/test/boundary.test.ts',
  'server/test/client.test.ts',
  'server/test/domain.test.ts',
  'server/test/linked.test.ts',
  'server/test/links.test.ts',
  'server/test/local-issuer.ts',
  'server/test/memory.ts',
  'server/test/oauth.test.ts',
  'server/test/owner.test.ts',
  'server/test/package.test.ts',
  'server/test/policy.test.ts',
  'server/test/reports.test.ts',
  'server/test/resource.test.ts',
  'server/test/review.test.ts',
  'server/test/staging.test.ts',
  'server/test/store-firestore.test.ts',
  'server/test/store.test.ts',
  'server/test/summary.test.ts',
  'server/test/timing.ts',
  'web/app.js',
  'web/account.js',
  'web/cloud.js',
  'web/icons.js',
  'web/index.html',
  'web/styles.css',
  'web/pwa.js',
  'web/sw.js',
  'web/manifest.webmanifest',
  'web/favicon.svg',
  'web/favicon-dark.svg',
  'web/favicon.ico',
  'web/apple-touch-icon.png', 'web/apple-touch-icon-dark.png',
  'web/icon-192.png',
  'web/icon-512.png',
  'web/site-config.example.js', 'web/package.json', 'web/package-lock.json', 'dist/core-release.json',
  'raycast/package.json',
  'raycast/package-lock.json',
  'raycast/tsconfig.json',
  'raycast/eslint.config.mjs',
  'raycast/.prettierignore',
  'raycast/.prettierrc',
  'raycast/.gitignore',
  'raycast/README.md',
  'raycast/DEVELOPMENT.md',
  'raycast/LICENSE',
  'raycast/THIRD_PARTY_NOTICES.md',
  'raycast/licenses/daily-karte-LICENSE',
  'raycast/assets/icon.png',
  'raycast/src/auth.ts',
  'raycast/src/service.ts',
  'raycast/src/types.ts',
  'raycast/src/lib/http.ts',
  'raycast/src/lib/session.ts',
  'raycast/CHANGELOG.md',
  'raycast/store/CHANGELOG.md',
  'raycast/metadata/daily-karte-1.png',
  'raycast/metadata/daily-karte-2.png',
  'raycast/metadata/daily-karte-3.png',
  'raycast/src/components.tsx',
  'raycast/src/lib/firestore.ts',
  'raycast/src/lib/forms.ts',
  'raycast/src/lib/presentation.ts',
  'raycast/src/lib/calendar.ts',
  'raycast/src/card-form.tsx',
  'raycast/src/entry-form.tsx',
  'raycast/src/entry-item.tsx',
  'raycast/src/this-week.tsx',
  'raycast/src/record-activity.tsx',
  'raycast/src/today.tsx',
  'raycast/tests/recording.test.ts', 'scripts/check-clients.mjs',
  'raycast/tests/firestore.test.ts',
  'raycast/tests/presentation.test.ts',
  'raycast/tests/calendar.test.ts',
  'raycast/tests/session.test.ts',
  'scripts/render-icons.mjs', 'web/icon-1024.png', 'dist/icon-1024.png', 'dist/manifest-dark.webmanifest',
  'web/icon-dark-192.png', 'web/icon-dark-512.png', 'web/icon-dark-1024.png',
  'dist/icon-dark-192.png', 'dist/icon-dark-512.png', 'dist/icon-dark-1024.png',
]);
const skipped = new Set(['.git', 'node_modules', '.artifacts']);
const patterns = [
  ['private key', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
  ['GitHub credential', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ['AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['Google API key', /\bAIza[A-Za-z0-9_-]{35}\b/],
  ['JWT credential', /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\b/],
  ['literal secret', /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["'][A-Za-z0-9+/=_-]{16,}["']/i],
];
const productionProject = ['daily', 'karte'].join('');
const authorBinding = new RegExp(`\\b${productionProject}\\b`);
const findings = [];
const found = new Set();

async function inspect(directory, relative = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!relative && skipped.has(entry.name)) continue;
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (name === 'packages/core/lib' || name === 'raycast/node_modules' || name === 'web/node_modules'
      || name === 'server/node_modules') continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      findings.push(`${name}: symbolic links are not allowed in the release`);
      continue;
    }
    if (entry.isDirectory()) {
      if (![...allowed].some(file => file.startsWith(`${name}/`))) {
        findings.push(`${name}: unexpected directory was not opened`);
      } else {
        await inspect(absolute, name);
      }
      continue;
    }
    if (!entry.isFile() || !allowed.has(name)) {
      findings.push(`${name}: unexpected file was not opened`);
      continue;
    }
    found.add(name);
    if (/^(web|dist)\/icon-dark-(192|512|1024)\.png$/.test(name)) continue;
    if (['web/favicon.ico', 'web/apple-touch-icon.png', 'web/icon-192.png', 'web/icon-512.png', 'raycast/assets/icon.png', 'raycast/metadata/daily-karte-1.png', 'raycast/metadata/daily-karte-2.png', 'raycast/metadata/daily-karte-3.png', 'docs/login.jpg', 'dist/favicon.ico', 'dist/apple-touch-icon.png', 'dist/icon-192.png', 'dist/icon-512.png', 'web/icon-1024.png', 'dist/icon-1024.png', 'web/apple-touch-icon-dark.png', 'dist/apple-touch-icon-dark.png'].includes(name)) continue;
    const source = await readFile(absolute, 'utf8');
    for (const [index, line] of source.split('\n').entries()) {
      for (const [label, pattern] of patterns) {
        if (pattern.test(line)) findings.push(`${name}:${index + 1}: ${label}`);
      }
      if (line.includes('/Users/' + 'wei/')) {
        findings.push(`${name}:${index + 1}: personal filesystem path`);
      }
      // Permit only the audited workflow line setting the public Hosting target, never a shipped app binding.
      const hostingTarget = name === '.github/workflows/ci.yml' && line === `      FIREBASE_PROJECT_ID: ${productionProject}`;
      if (!hostingTarget && !name.endsWith('.md') && name !== 'raycast/src/service.ts' && authorBinding.test(line)) {
        findings.push(`${name}:${index + 1}: author-owned backend binding`);
      }
    }
  }
}

await inspect(root);
for (const file of allowed) {
  if (!found.has(file)) findings.push(`${file}: required release file is missing`);
}
const siteConfig = await readFile(path.join(root, 'dist/site-config.js'), 'utf8');
if (!/export const FIREBASE_PROJECT_ID = '';/.test(siteConfig)) {
  findings.push('dist/site-config.js: public releases must disable cloud connectivity by default');
}
if (findings.length) {
  process.stderr.write(`${findings.join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`The release check passed for ${found.size} reviewed files.\n`);
}
