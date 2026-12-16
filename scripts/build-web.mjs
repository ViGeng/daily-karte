import { access, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';

const check = process.argv.includes('--check');
const files = [
  'app.js', 'habits.js', 'account.js', 'cloud.js', 'icons.js', 'index.html', 'styles.css',
  'pwa.js', 'sw.js', 'manifest.webmanifest', 'favicon.svg', 'favicon-dark.svg', 'favicon.ico',
  'apple-touch-icon.png', 'apple-touch-icon-dark.png', 'icon-192.png', 'icon-512.png', 'icon-1024.png',
];
await mkdir(new URL('../dist/', import.meta.url), { recursive: true });
for (const name of files) {
  const source = new URL(`../web/${name}`, import.meta.url);
  const output = new URL(`../dist/${name}`, import.meta.url);
  if (check) {
    if (!(await readFile(source)).equals(await readFile(output))) {
      throw new Error(`${name} differs from its Web source. Run npm run build:web.`);
    }
  } else await copyFile(source, output);
}

// Give the opt-in install page identical app/manifest metadata and entry points.
const index = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
const installDark = index.replace(/(rel="apple-touch-icon" href=")apple-touch-icon\.png(?=[?"])/, '$1apple-touch-icon-dark.png');
if (installDark === index) throw new Error('Could not find the default Apple touch icon link.');
const installPage = new URL('../dist/install-dark.html', import.meta.url);
if (check) {
  if (await readFile(installPage, 'utf8') !== installDark) {
    throw new Error('install-dark.html differs from its Web source. Run npm run build:web.');
  }
} else await writeFile(installPage, installDark);

// The build creates a default only when no deployment configuration exists.
const config = new URL('../dist/site-config.js', import.meta.url);
try {
  await access(config);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  if (check) throw new Error('The deployment configuration is missing. Run npm run build:web.');
  await copyFile(new URL('../web/site-config.example.js', import.meta.url), config);
}
process.stdout.write(check ? 'The Web output matches its platform sources.\n' : 'The Web output was generated. Existing deployment configuration was retained.\n');
