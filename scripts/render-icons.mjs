// One-off artwork build, independent of the app and its normal install:
// npm install --prefix .artifacts/icons --ignore-scripts --no-save sharp@0.34.5
// node scripts/render-icons.mjs && npm run build:web
import { Buffer } from 'node:buffer';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const root = new URL('../', import.meta.url);
const sharp = createRequire(new URL('.artifacts/icons/package.json', root))('sharp');
const source = await readFile(new URL('web/favicon.svg', root), 'utf8');
const light = source.replace(/<style>[\s\S]*?<\/style>/, '');
// Apply the same dark style unconditionally in the non-browser SVG renderer.
const dark = source.replace(/@media \(prefers-color-scheme: dark\)\s*\{([\s\S]+?)\}\s*<\/style>/, '$1</style>');
// Let iOS, macOS and other maskable launchers apply their own corner shape.
const fullBleed = light.replace(' clip-path="url(#frame)"', '').replace(/<use id="outline"[^>]*\/>/, '');

function render(svg, size) {
  const image = sharp(Buffer.from(svg), { density: 1152 }).resize(size);
  if (svg === fullBleed) image.removeAlpha();
  return image.png({ compressionLevel: 9 }).toBuffer();
}

for (const [file, svg, size] of [
  ['web/apple-touch-icon.png', fullBleed, 180],
  ['web/icon-1024.png', fullBleed, 1024],
  ['web/icon-192.png', light, 192],
  ['web/icon-512.png', light, 512],
  ['raycast/assets/icon.png', light, 512],
  ['raycast/assets/icon@dark.png', dark, 512],
]) await writeFile(new URL(file, root), await render(svg, size));

// The ICO directory points to PNG frames, one for each size advertised in HTML.
const sizes = [16, 32, 48];
const header = Buffer.alloc(6 + sizes.length * 16);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
const frames = [header];
let offset = header.length;
for (const [i, size] of sizes.entries()) {
  const frame = await render(light, size);
  const entry = 6 + i * 16;
  header[entry] = header[entry + 1] = size;
  header.writeUInt16LE(1, entry + 4);
  header.writeUInt16LE(32, entry + 6);
  header.writeUInt32LE(frame.length, entry + 8);
  header.writeUInt32LE(offset, entry + 12);
  frames.push(frame);
  offset += frame.length;
}
await writeFile(new URL('web/favicon.ico', root), Buffer.concat(frames));
