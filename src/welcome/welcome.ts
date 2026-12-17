import { DOWNLOAD_URL } from '../lib/defaults.ts';

// Opened in a tab after installation: what the extension does, whether the Mac app is reachable, and the notice to confirm.
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

for (const element of document.querySelectorAll<HTMLElement>('[data-i18n]')) {
  element.textContent = chrome.i18n.getMessage(element.dataset.i18n!);
}
$<HTMLAnchorElement>('downloadLink').href = DOWNLOAD_URL;

function showDone(done: boolean): void {
  $('notice').hidden = done;
  $('done').hidden = !done;
}

async function refreshApp(): Promise<void> {
  const status = await chrome.runtime.sendMessage({ type: 'status' });
  const running = Boolean(status?.appRunning);
  // Chrome reports a missing or foreign host manifest: the app is not installed or browser context is off in it.
  const missing = !status?.connected && /not found|forbidden/i.test(status?.lastError ?? '');
  $('dot').classList.toggle('on', running);
  $('appState').textContent = chrome.i18n.getMessage(running ? 'appConnected' : missing ? 'appMissing' : 'appNotRunning');
  $('download').hidden = running || !missing;
}

$('confirm').addEventListener('click', async () => {
  await chrome.storage.local.set({ disclosureSeen: true });
  showDone(true);
  await refreshApp();
});
$('close').addEventListener('click', () => window.close());

void chrome.storage.local.get('disclosureSeen').then(({ disclosureSeen }) => showDone(disclosureSeen === true));
void refreshApp();
// The user may install or start the Mac app while the tab is open.
setInterval(() => void refreshApp(), 2_000);
