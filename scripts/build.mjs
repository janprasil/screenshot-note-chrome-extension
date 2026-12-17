// Bundles the extension ready for "Load unpacked": production into dist/, staging into dist-staging/, local into dist-local/.
import { build, context } from 'esbuild';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { ENVIRONMENTS } from './environments.mjs';

const watch = process.argv.includes('--watch');

// Own variable, so SCREENSHOT_NOTE_ENV exported for the Mac build does not change a plain npm run build.
const environment = process.env.SN_EXTENSION_ENV ?? 'production';
if (!Object.hasOwn(ENVIRONMENTS, environment)) throw new Error(`SN_EXTENSION_ENV must be production, staging or local, not ${environment}`);
const env = ENVIRONMENTS[environment];
const out = env.out;
console.log(`${environment}: ${out}/, native host ${env.host}, extension ID ${env.id}`);

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const common = { bundle: true, target: 'chrome116', sourcemap: watch ? 'inline' : false, logLevel: 'info', define: { __SN_NATIVE_HOST__: JSON.stringify(env.host) } };
const configs = [
  { ...common, entryPoints: ['src/background.ts'], outfile: `${out}/background.js`, format: 'esm' },
  { ...common, entryPoints: ['src/popup/popup.ts'], outfile: `${out}/popup.js`, format: 'esm' },
  { ...common, entryPoints: ['src/welcome/welcome.ts'], outfile: `${out}/welcome.js`, format: 'esm' },
  // Content scripts cannot be ES modules.
  { ...common, entryPoints: ['src/inject.ts'], outfile: `${out}/inject.js`, format: 'iife' },
  { ...common, entryPoints: ['src/content.ts'], outfile: `${out}/content.js`, format: 'iife' },
];

const manifest = JSON.parse(await readFile('src/manifest.json', 'utf8'));
if (env.key) manifest.key = env.key;
await writeFile(`${out}/manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);
await cp('src/_locales', `${out}/_locales`, { recursive: true });
// The suffix tells the builds apart in chrome://extensions and the toolbar.
if (env.suffix) {
  for (const locale of await readdir(`${out}/_locales`)) {
    const file = `${out}/_locales/${locale}/messages.json`;
    const messages = JSON.parse(await readFile(file, 'utf8'));
    messages.name.message += env.suffix;
    await writeFile(file, `${JSON.stringify(messages, null, 2)}\n`);
  }
}
await cp('src/icons', `${out}/icons`, { recursive: true });
await cp('src/popup/popup.html', `${out}/popup.html`);
await cp('src/popup/popup.css', `${out}/popup.css`);
await cp('src/welcome/welcome.html', `${out}/welcome.html`);
await cp('src/welcome/welcome.css', `${out}/welcome.css`);

if (watch) {
  for (const config of configs) await (await context(config)).watch();
} else {
  await Promise.all(configs.map((config) => build(config)));
}
