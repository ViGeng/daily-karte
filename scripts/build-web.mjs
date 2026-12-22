import { access, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';

const check = process.argv.includes('--check');
const files = [
  'app.js', 'recording.js', 'habits.js', 'account.js', 'cloud.js', 'icons.js', 'index.html', 'styles.css',
  'pwa.js', 'sw.js', 'manifest.webmanifest', 'favicon.svg', 'favicon-dark.svg', 'favicon.ico',
  'apple-touch-icon.png', 'apple-touch-icon-dark.png', 'icon-192.png', 'icon-512.png', 'icon-1024.png',
  'icon-dark-192.png', 'icon-dark-512.png', 'icon-dark-1024.png',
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

// An installer may inspect the launch URL and manifest instead of the current
// document. Keep every install hint dark, but preserve the same app id and scope.
const index = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
const installDark = index
  .replace(/^  <link rel="icon" .*\n/gm, '')
  .replace('<link rel="apple-touch-icon" href="apple-touch-icon.png',
    '<link rel="icon" href="icon-dark-192.png" type="image/png" sizes="192x192">\n  <link rel="apple-touch-icon" href="apple-touch-icon-dark.png')
  .replace('href="manifest.webmanifest"', 'href="manifest-dark.webmanifest"');
if (!installDark.includes('href="apple-touch-icon-dark.png?') || !installDark.includes('href="manifest-dark.webmanifest"')) {
  throw new Error('Could not generate the dark install links.');
}
const manifest = JSON.parse(await readFile(new URL('../web/manifest.webmanifest', import.meta.url), 'utf8'));
const darkManifest = {
  ...manifest,
  start_url: './install-dark.html#today',
  background_color: '#141414',
  theme_color: '#141414',
  icons: manifest.icons.map(icon => ({ ...icon, src: icon.src.replace('icon-', 'icon-dark-') })),
};
for (const [name, content] of [
  ['install-dark.html', installDark],
  ['manifest-dark.webmanifest', JSON.stringify(darkManifest, null, 2) + '\n'],
]) {
  const output = new URL('../dist/' + name, import.meta.url);
  if (!check) await writeFile(output, content);
  else if (await readFile(output, 'utf8') !== content) throw new Error(name + ' is stale. Run npm run build:web.');
}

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
