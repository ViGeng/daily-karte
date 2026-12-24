import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import ts from 'typescript';

const root = new URL('../', import.meta.url);
const core = JSON.parse(await readFile(new URL('packages/core/package.json', root), 'utf8'));
const raycast = JSON.parse(await readFile(new URL('raycast/package.json', root), 'utf8'));
const web = JSON.parse(await readFile(new URL('web/package.json', root), 'utf8'));
const server = JSON.parse(await readFile(new URL('server/package.json', root), 'utf8'));
const release = core.version;
let integrity;
for (const [directory, manifest] of Object.entries({ web, raycast, server })) {
  const lock = JSON.parse(await readFile(new URL(directory + '/package-lock.json', root), 'utf8'));
  const dependency = lock.packages['node_modules/' + core.name];
  assert.equal(manifest.dependencies[core.name], release);
  assert.equal(lock.packages[''].dependencies[core.name], release);
  assert.equal(dependency.version, release);
  assert.equal(dependency.resolved, `https://registry.npmjs.org/daily-karte/-/daily-karte-${release}.tgz`);
  assert.match(dependency.integrity, /^sha512-/);
  integrity ??= dependency.integrity;
  assert.equal(dependency.integrity, integrity);
}
const journalFiles = new Set(['application.ts', 'contracts.ts', 'domain/index.ts', 'policy/index.ts', 'policy/drafts.ts']
  .map(name => new URL('server/src/' + name, root).href));
const journalLibraries = new Set(['daily-karte', 'zod', 'node:crypto', 'node:util']);
async function inspect(directory, platform) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const url = new URL(entry.name, directory);
    if (entry.isDirectory()) {
      await inspect(new URL(`${entry.name}/`, directory), platform);
    } else if (entry.isFile() && /\.(?:js|ts|tsx)$/.test(entry.name)) {
      if (platform === 'journal' && !journalFiles.has(url.href)) continue;
      const source = await readFile(url, 'utf8');
      const imports = [];
      const syntax = ts.createSourceFile(entry.name, source, ts.ScriptTarget.Latest, true);
      function visit(node) {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
          && ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) imports.push(node.arguments[0].text);
        if (platform === 'core' && ts.isPropertyAccessExpression(node)) {
          const owner = node.expression.getText(syntax);
          const browserGlobal = ['window', 'globalThis.window', 'globalThis.document'].includes(owner)
            || owner === 'document' && ['querySelector', 'getElementById', 'createElement', 'body', 'documentElement'].includes(node.name.text);
          assert.ok(!browserGlobal,
            `${url.pathname} must not access browser UI globals.`);
        }
        ts.forEachChild(node, visit);
      }
      visit(syntax);
      for (const specifier of imports) {
        if (platform === 'core') {
          assert.ok(specifier.startsWith('./')
            && new URL(specifier, url).href.startsWith(new URL('packages/core/src/', root).href),
          `${url.pathname} must not depend on a platform or external runtime.`);
        } else if (platform === 'journal') {
          assert.ok(journalLibraries.has(specifier)
            || (specifier.startsWith('.') && journalFiles.has(new URL(specifier, url).href)),
          `${url.pathname} must keep the journal independent of transport, storage and sign-in adapters.`);
        } else {
          assert.ok(!specifier.includes('packages/core') && !specifier.includes('/dist/') && !specifier.includes('/web/'),
            `${url.pathname} must consume the core through its npm exports.`);
        }
      }
    }
  }
}
await inspect(new URL('packages/core/src/', root), 'core');
await inspect(new URL('raycast/src/', root), 'raycast');
await inspect(new URL('server/src/', root), 'journal');
process.stdout.write('The core, journal and Raycast dependency boundaries passed.\n');
