import { DISCLOSURE_CONFIRMED, DOWNLOAD_URL } from '../lib/defaults.ts';
import { appState, byId as $, localize } from '../lib/page-ui.ts';

// Opened in a tab after installation: what the extension does and the notice to confirm; after that, whether the Mac app is reachable.
localize();
$<HTMLAnchorElement>('downloadLink').href = DOWNLOAD_URL;

let timer: ReturnType<typeof setInterval> | undefined;

async function refreshApp(): Promise<void> {
  const app = appState(await chrome.runtime.sendMessage({ type: 'status' }).catch(() => undefined));
  $('dot').classList.toggle('on', app.running);
  $('appState').textContent = app.message;
  $('download').hidden = !app.download;
}

function showDone(done: boolean): void {
  $('notice').hidden = done;
  $('done').hidden = !done;
  // The app state matters only once recording is allowed; before that it would greet a new user with a warning.
  if (done && !timer) {
    void refreshApp();
    // The user may install or start the Mac app while the tab is open.
    timer = setInterval(() => void refreshApp(), 2_000);
  }
}

async function refreshNotice(): Promise<void> {
  const { disclosureSeen, disclosurePagesSeen } = await chrome.storage.local.get(['disclosureSeen', 'disclosurePagesSeen']);
  // Who confirmed an older notice sees only what is new.
  if (disclosureSeen === true) $('disclosureText').textContent = chrome.i18n.getMessage('disclosurePages');
  showDone(disclosureSeen === true && disclosurePagesSeen === true);
}

$('confirm').addEventListener('click', () => void chrome.storage.local.set(DISCLOSURE_CONFIRMED));
$('close').addEventListener('click', () => window.close());
// Confirming here or in the popup both end up in storage.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ('disclosureSeen' in changes || 'disclosurePagesSeen' in changes)) void refreshNotice();
});
void refreshNotice();
