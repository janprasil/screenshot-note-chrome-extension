// Helpers shared by the popup and the welcome page.

export const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** Fills every [data-i18n] element and sets the page language. */
export function localize(): void {
  document.documentElement.lang = chrome.i18n.getUILanguage();
  for (const element of document.querySelectorAll<HTMLElement>('[data-i18n]')) {
    element.textContent = chrome.i18n.getMessage(element.dataset.i18n!);
  }
}

export interface AppStatus {
  appRunning?: boolean;
  connected?: boolean;
  lastError?: string;
  protocolNotice?: string;
}

/** What to say about the Mac app, and whether to offer the download. */
export function appState(status: AppStatus | undefined): { running: boolean; message: string; download: boolean } {
  const running = Boolean(status?.appRunning);
  // Chrome reports a missing or foreign host manifest: the app is not installed or browser context is off in it.
  const missing = !status?.connected && /not found|forbidden/i.test(status?.lastError ?? '');
  const notices: Record<string, string> = { extension: 'updateExtension', app: 'updateApp' };
  const key = running ? 'appConnected' : (notices[status?.protocolNotice ?? ''] ?? (missing ? 'appMissing' : 'appNotRunning'));
  return { running, message: chrome.i18n.getMessage(key), download: !running && missing };
}
