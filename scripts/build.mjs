// Bundles the extension into dist/ ready for "Load unpacked".
import { build, context } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

const watch = process.argv.includes('--watch');
const out = 'dist';

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

// Each Mac app environment registers its own native host; staging and local builds of the extension talk to theirs.
const HOSTS = {
  production: 'cz.janprasil.screenshotnote.bridge',
  staging: 'cz.janprasil.screenshotnote.staging.bridge',
  local: 'cz.janprasil.screenshotnote.local.bridge',
};
// Own variable, so SCREENSHOT_NOTE_ENV exported for the Mac build does not change a plain npm run build.
const environment = process.env.SN_EXTENSION_ENV ?? 'production';
if (!(environment in HOSTS)) throw new Error(`SN_EXTENSION_ENV must be production, staging or local, not ${environment}`);
console.log(`Native host: ${HOSTS[environment]} (${environment})`);

const common = { bundle: true, target: 'chrome116', sourcemap: watch ? 'inline' : false, logLevel: 'info', define: { __SN_NATIVE_HOST__: JSON.stringify(HOSTS[environment]) } };
const configs = [
  { ...common, entryPoints: ['src/background.ts'], outfile: `${out}/background.js`, format: 'esm' },
  { ...common, entryPoints: ['src/popup/popup.ts'], outfile: `${out}/popup.js`, format: 'esm' },
  // Content scripts cannot be ES modules.
  { ...common, entryPoints: ['src/inject.ts'], outfile: `${out}/inject.js`, format: 'iife' },
  { ...common, entryPoints: ['src/content.ts'], outfile: `${out}/content.js`, format: 'iife' },
];

await cp('src/manifest.json', `${out}/manifest.json`);
await cp('src/_locales', `${out}/_locales`, { recursive: true });
await cp('src/icons', `${out}/icons`, { recursive: true });
await cp('src/popup/popup.html', `${out}/popup.html`);
await cp('src/popup/popup.css', `${out}/popup.css`);

if (watch) {
  for (const config of configs) await (await context(config)).watch();
} else {
  await Promise.all(configs.map((config) => build(config)));
}
