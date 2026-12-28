# Chrome Web Store listing

## Release steps

Steps 1–3 are done: the item ID is `ncpmdpnmhemklklkakeonmkhoclfngjk`.

1. Create the item in the Developer Dashboard and upload the output of `npm run package:store` (a zip without `key`).
2. The Store assigns the extension ID. Put its public key (Package → Public key) into `src/manifest.json` as `key`, so the development build has the same ID as the Store build.
3. The production Mac app and `dev-host/install.sh` (production) list only that ID in `allowed_origins`. Staging and local use their own IDs (`scripts/environments.mjs`).
4. Privacy policy URL in the Dashboard: https://screenshotnote.com/legal/apps_privacy (article 4 covers the extension; the text is managed in Backoffice).
5. Fill in Privacy practices as described below.

## Listing description: requirements

Put this near the top of the Store description, with the link:

> Requires the Screenshot Note app for Mac (https://screenshotnote.com/download) with browser context switched on. Without the running app the extension records nothing; its window says what to do.

## Single purpose

Attach the browser context (console messages, network requests and a map of visible page elements) of the current tab to screenshots taken with the Screenshot Note Mac app (or export it as JSON/HAR on the user's request), so bugs can be reported with the technical details developers need.

## Permission justifications

- **Host permissions `<all_urls>`**: The user can debug any website and takes the screenshot in the Mac app, without clicking the extension icon, so `activeTab` cannot be used. The extension must buffer console and network events on that site before the screenshot is taken.
- **webRequest**: Records request metadata (URL, method, status, timing, headers) of each tab into a short in-memory buffer. Header values of cookies and authorization headers are redacted before export. Requests are only observed, never blocked or modified.
- **scripting**: Registers the MAIN-world page recorder (console and fetch/XHR) dynamically, only while recording is active (notice confirmed, Mac app running, recording not switched off), so no page script is injected otherwise; a static manifest entry would run in every page all the time. Adds it to already open tabs when recording starts or, in session mode, when a session starts in the Mac app.
- **nativeMessaging**: Sends the redacted context to the locally installed Screenshot Note Mac app when the user takes a screenshot. The extension talks only to its own native host.
- **storage**: Stores the user's settings (recording on/off, when to record, console and network switches, body recording, buffer length), whether a session is open in the Mac app and whether the first-run notice and the notice about the pages of a video were confirmed, and keeps the network buffer in session storage (memory only) across service worker restarts.

Remote code: none. All code is bundled in the package.

## Privacy practices (Dashboard)

Data collected (tick each category):

- **Web history**: URLs and titles of pages and requests in all tabs except incognito.
- **User activity**: network monitoring (request metadata of all tabs except incognito: URL, method, status, timing, headers, server IP).
- **Website content**: console messages, optional request/response bodies, the map of visible page elements with their texts.
- **Authentication information**: cookie names and header names; values are redacted.
- **Personally identifiable information** and **Personal communications**: only incidentally, as part of page content the user captures (names, e-mail addresses or messages shown on the page, in console messages or in request bodies).

Also part of the context, not a separate category: user agent, browser language, window position and size.

Certify: data is not sold, not used for purposes unrelated to the single purpose, not used for creditworthiness or lending.

## Listing description: disclosure

Put this paragraph near the top of the Store description:

> The extension records nothing until you confirm the notice it opens after installation. Then recording is on by default while the Screenshot Note app runs: the extension keeps console messages and network request metadata of all tabs (except incognito) in browser memory for 1 to 10 minutes. With a screenshot it also attaches a map of the visible page elements and their texts. While a video is recorded, it keeps the addresses and titles of all pages seen in the recorded window, with their console and network, for the whole recording and attaches them to the video. The data leaves the browser only when you take a screenshot or record a video in the Screenshot Note Mac app or download it from the extension window, after cookies, authorization headers and tokens are hidden. In the extension window you can switch recording off, limit it to sessions in Screenshot Note, or record only the console or only the network.

After installation the extension opens a welcome page in a tab (`welcome.html`) with the notice (`disclosure` in `src/_locales`, worded as in the listing above); until the user confirms it, the popup shows only the same notice, without status or settings. Until then nothing is recorded in any mode (`effectiveSettings` in `src/lib/defaults.ts`).

## Limited Use

Add to the listing and keep in the privacy policy (apps_privacy art. 4):

> The use of information received from this extension adheres to the Chrome Web Store User Data Policy, including the Limited Use requirements.

## Privacy policy

The policy is not kept in this repository. The published text is https://screenshotnote.com/legal/apps_privacy, article 4. Technical details for that page are in [PRIVACY.md](PRIVACY.md). Contact: support@performance4.cz.
