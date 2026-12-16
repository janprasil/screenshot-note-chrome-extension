import { DOWNLOAD_URL, readSettings } from '../lib/defaults.ts';
import type { CaptureBundle, RecorderSettings } from '../lib/types.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

for (const element of document.querySelectorAll<HTMLElement>('[data-i18n]')) {
  element.textContent = chrome.i18n.getMessage(element.dataset.i18n!);
}

async function load(): Promise<void> {
  const { settings: stored } = await chrome.storage.local.get('settings');
  const settings = readSettings(stored);
  $<HTMLSelectElement>('mode').value = settings.mode;
  $<HTMLInputElement>('recordConsole').checked = settings.recordConsole;
  $<HTMLInputElement>('recordNetwork').checked = settings.recordNetwork;
  $<HTMLInputElement>('recordBodies').checked = settings.recordBodies;
  $<HTMLSelectElement>('bufferMs').value = String(settings.bufferMs);
  syncControls();
  // The notice about default recording (Chrome Web Store prominent disclosure) stays until the user confirms it.
  const { disclosureSeen } = await chrome.storage.local.get('disclosureSeen');
  $('disclosure').hidden = disclosureSeen === true;
  await refreshStatus();
}

async function save(): Promise<void> {
  const settings: RecorderSettings = {
    mode: readSettings({ mode: $<HTMLSelectElement>('mode').value }).mode,
    recordConsole: $<HTMLInputElement>('recordConsole').checked,
    recordNetwork: $<HTMLInputElement>('recordNetwork').checked,
    recordBodies: $<HTMLInputElement>('recordBodies').checked,
    bufferMs: Number($<HTMLSelectElement>('bufferMs').value),
  };
  syncControls();
  await chrome.storage.local.set({ settings });
  await refreshStatus();
}

function syncControls(): void {
  $<HTMLFieldSetElement>('options').disabled = $<HTMLSelectElement>('mode').value === 'off';
  // Bodies are part of network recording.
  $<HTMLInputElement>('recordBodies').disabled = !$<HTMLInputElement>('recordNetwork').checked;
  $('modeHint').hidden = $<HTMLSelectElement>('mode').value !== 'session';
}

async function refreshStatus(): Promise<void> {
  const status = await chrome.runtime.sendMessage({ type: 'status' });
  const running = Boolean(status?.appRunning);
  $('dot').classList.toggle('on', running);
  // Without the app the hint below says it; the status line would repeat it.
  $('status').textContent = running ? chrome.i18n.getMessage('appConnected') : '';
  $('status').title = status?.lastError ?? '';
  // Chrome reports a missing or foreign host manifest: the app is not installed or browser context is off in it.
  const missing = !status?.connected && /not found|forbidden/i.test(status?.lastError ?? '');
  $('appHint').hidden = running;
  // Reconnecting makes sense only while the app is not connected.
  $('reconnect').hidden = running;
  const notices: Record<string, string> = { extension: 'updateExtension', app: 'updateApp' };
  const update = notices[status?.protocolNotice ?? ''];
  $('appHint').textContent = chrome.i18n.getMessage(update ?? (missing ? 'appMissing' : 'appNotRunning'));
  $('download').hidden = !missing;
  // Nothing is recorded, so there is nothing to download.
  $<HTMLButtonElement>('export').disabled = !status?.recording;
  // Session state matters only in session mode with a running app.
  const sessionMode = running && $<HTMLSelectElement>('mode').value === 'session';
  // A stopped app reports no features either; only a running app without session support gets the warning.
  const unsupported = sessionMode && !status?.hostSessions;
  $('sessionUnsupported').hidden = !unsupported;
  $('sessionState').hidden = !sessionMode || unsupported;
  $('sessionState').textContent = chrome.i18n.getMessage(status?.sessionActive ? 'sessionRunning' : 'sessionWaiting');
}

function showError(message: string): void {
  const element = $('error');
  element.textContent = `${chrome.i18n.getMessage('exportFailed')}: ${message}`;
  element.hidden = false;
}

async function exportBundle(): Promise<void> {
  $('error').hidden = true;
  const result = (await chrome.runtime.sendMessage({ type: 'export' })) as { ok: boolean; bundle?: CaptureBundle; error?: string };
  if (!result?.ok || !result.bundle) return showError(result?.error ?? 'unknown');
  const stamp = result.bundle.capturedAt.replace(/[:.]/g, '-');
  download(`screenshot-note-context-${stamp}.json`, result.bundle);
  if (result.bundle.har) download(`screenshot-note-${stamp}.har`, result.bundle.har);
}

function download(name: string, data: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

for (const id of ['mode', 'recordConsole', 'recordNetwork', 'recordBodies', 'bufferMs']) $(id).addEventListener('change', () => void save());
$('disclosureOk').addEventListener('click', async () => {
  await chrome.storage.local.set({ disclosureSeen: true });
  $('disclosure').hidden = true;
  // The tab opened after installation has done its job.
  if (new URLSearchParams(location.search).has('welcome')) window.close();
  else await refreshStatus();
});
$('export').addEventListener('click', () => void exportBundle().catch((error) => showError(String(error))));
$('reconnect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'reconnect' });
  setTimeout(() => void refreshStatus(), 1_000);
});

$('reconnect').title = chrome.i18n.getMessage('reconnect');
$('reconnect').setAttribute('aria-label', chrome.i18n.getMessage('reconnect'));
$<HTMLAnchorElement>('downloadLink').href = DOWNLOAD_URL;
void load();
