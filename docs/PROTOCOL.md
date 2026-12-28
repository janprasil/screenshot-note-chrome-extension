# Extension ↔ Screenshot Note protocol (v1)

Contract between this extension and the Screenshot Note macOS app. How the app stores and syncs the context is described in `docs/BROWSER-CONTEXT.md` of the `screenshot-note` repository.

## Architecture

```text
Chrome tab ──(MAIN world: inject.js)── console, errors, fetch/XHR
     │                                     │ MessageChannel (JSON text)
     └─(isolated: content.js) ring buffer ◄┘, element map, geometry
                │ chrome.tabs.sendMessage
background.js ── webRequest ring buffer per tab, redaction, HAR, bundle
                │ Native Messaging (stdio, 4-byte LE length + JSON)
screenshot-note-bridge (helper inside the app bundle)
                │ Unix socket ~/Library/Application Support/Screenshot Note/bridge.sock
Screenshot Note.app ── attaches the context to the screenshot
```

- Only the extension can open a Native Messaging connection. It therefore connects on startup and keeps the port open. The open port also keeps the service worker alive.
- The bridge must run even when the app is not running. It reconnects to the app socket every 2 s. If the bridge exits, the extension reconnects with a backoff from 5 s to 5 min.

## Host registration

- Name: `cz.janprasil.screenshotnote.bridge` for the production app. The staging and local builds of the app register `cz.janprasil.screenshotnote.staging.bridge` and `cz.janprasil.screenshotnote.local.bridge`, with their own socket, so they can run next to production. The extension connects to one host chosen at build time: `npm run build` (production, also the Store package), `npm run build:staging`, `npm run build:local` (`SN_EXTENSION_ENV`; `watch:staging` and `watch:local` likewise).
- The app installs the manifest `<name>.json` (when the feature is switched on) into:
  - Chrome: `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`
  - Chrome Beta/Canary: `…/Google/Chrome Beta|Chrome Canary/NativeMessagingHosts/`
  - Edge: `~/Library/Application Support/Microsoft Edge/NativeMessagingHosts/`
  - Brave: `~/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/`
  - Arc: `~/Library/Application Support/Arc/User Data/NativeMessagingHosts/`
  - Chromium: `~/Library/Application Support/Chromium/NativeMessagingHosts/`
  - It writes only where the browser's Application Support directory exists.
- `allowed_origins` contains only the extension ID of the matching environment:
  - production (`cz.janprasil.screenshotnote.bridge`): `ncpmdpnmhemklklkakeonmkhoclfngjk`, shared by the Chrome Web Store and the `dist/` build (`key` in `src/manifest.json` is the Store's public key);
  - staging (`cz.janprasil.screenshotnote.staging.bridge`): `ilnmfmmadipjopokdokijlfmopeghman`, the `dist-staging/` build;
  - local (`cz.janprasil.screenshotnote.local.bridge`): `bihagocnkaofmhdkjhmdjflddhkkholb`, the `dist-local/` build.
- The keys and IDs are in `scripts/environments.mjs`; a change there needs the same change in the Mac app (`NativeHostRegistration.allowedOrigins`).
- `path` points to `Screenshot Note.app/Contents/MacOS/screenshot-note-bridge`. The manifest is rewritten when the app moves.
- `dev-host/` provides a host for development (see README).

## Messages

Extension → host:

| type | fields | meaning |
|---|---|---|
| `hello` | `protocol`, `extensionVersion`, `browser`, `features?` | sent after connecting; `features` is `["session", "record", "pages"]` |
| `pong` | `id`, `protocol`, `enabled`, `recording?` | reply to `ping`; `recording` says whether anything is recorded right now |
| `capture.result` | `id`, `bundle` | result, format below |
| `capture.error` | `id`, `code`, `message` | `disabled` (nothing recorded right now; before the first-run notice is confirmed the message says so), `no-tab`, `too-large`, `internal` |
| `record.result` | `id`, `track` | reply to `record.stop`, see [Recording](#recording) |
| `record.error` | `id`, `code`, `message` | codes as `capture.error`; can also come right after `record.start` |

Host → extension:

| type | fields | meaning |
|---|---|---|
| `hello` | `protocol`, `app?: {version, running}`, `features?` | confirms the connection; the app sends `features: ["session", "record", "pages"]` (older apps fewer) |
| `ping` | `id` | availability check |
| `capture.request` | `id`, `policy?`, `target?`, `recording?` | asks for context; `recording` asks for the pages of a video, see [Pages of a video](#pages-of-a-video) |
| `session.start` | `session` | a session is open in the app |
| `session.end` | `session` | the session was saved or discarded |
| `record.start` | `id`, `target?`, `policy?`, `intervalMs?` | start the element track of a video recording |
| `record.stop` | `id` | end it and send `record.result` |
| `pages.start` | `id`, `target?`, `policy?` | start recording the pages of a video |
| `pages.stop` | `id` | discard that recording, no reply |

The message shapes live in `src/lib/messages.ts` (`HostToExtension`, `ExtensionToHost`, `CaptureErrorCode`). The extension connects only after a host `hello` with the same `protocol`; until then it ignores the host's other messages. A `hello` with another `protocol` is reported in the popup (which side to update) and nothing is recorded. A malformed message is dropped.

`docs/fixtures/*.json` are golden examples generated by the extension tests (`UPDATE_FIXTURES=1 npm test`, otherwise the tests fail when they are stale): `hello`, `pong`, `capture-result`, `capture-error`, a normalized edge-case `policy` and `contract.json` (protocol, window tolerance, list limits). The Mac tests read a copy of them, and `dev-host/host.mjs` takes the protocol from `contract.json`.

### Sessions

Nothing is recorded until the user confirms the first-run notice (opened in a tab after install or update; until then `pong.enabled` is false and `capture.request` ends in `disabled`). After that, the extension records only while the app runs: from a `hello` without `app.running: false` until an offline `hello` or a lost connection (any `app` mode). With the notice confirmed, the default mode "Continuously while Screenshot Note runs" needs nothing more, so it works with every app version. In mode "Only during a session" the extension records only while the app also reports at least one open session.

- `session` is an opaque string ID, 1 to 200 characters. Start and end are idempotent; the extension keeps at most 32 open IDs.
- The app sends `session.start` before the `capture.request` of the first screenshot of a session (also from Shortcuts actions and screen recordings), so the first screenshot gets what the extension has (usually nothing). It sends `session.end` when the session is saved, discarded or parked, and when the app quits.
- Every `hello` from the host ends all sessions. The app re-sends `session.start` for its open sessions right after its own `hello`. The bridge's offline `hello` (`app.running: false`, the app quit or crashed) and a lost Native Messaging connection therefore stop recording too.
- An app without `features: ["session"]` never sends session messages. In session mode the extension then records nothing and the popup asks the user to update the app; it never falls back to recording all the time.
- In mode "Continuously" the session messages have no effect.
- The protocol stays at version 1: the messages are additions that older apps and extensions ignore. The app (4.7 and older) accepts only extensions with `protocol` 1, so a version bump would cut them off.

`target` (all optional):
- `windowBounds: {x, y, width, height}`: the browser window from `CGWindowListCopyWindowInfo` in points, origin top left. The extension matches it against `chrome.windows` with a tolerance of 8 points on all four values. The Mac checks the bundle's window with the same tolerance on `x`, `y` and height; width sets the scale for page zoom (window width over `outerWidth`), so it has no tolerance of its own.
- `windowTitle`: fallback match on the title of the active tab.
- `tabId`: direct choice (reserve). Accepted only for the active tab of a window. Otherwise the whole `target` is ignored.
- Without a match, the last focused window is used.

`policy` (`CapturePolicy`) is set by the app. Missing fields get the defaults from `src/lib/defaults.ts`. The policy can only add redaction, never remove it:
- `includeConsole` and `includeNetwork` apply only while the user records that source (popup switches); otherwise they are `false`, whatever the host sends.
- `redactCookies` and `redactAuthHeaders` are always `true`, whatever the host sends.
- `redactHeaders`, `redactQueryParams` and `redactBodyKeys` from the host are added to the defaults. Like on the Mac (`ContextPolicy.names`): values are split at `,`, `;` and line breaks, names are trimmed of Swift whitespace (tab, space separators, U+200B), names with control or format characters (Cc, Cf) or over 200 grapheme clusters are skipped, duplicates are compared like Swift's `caseInsensitiveCompare` (canonical equivalence and full case folding, also against the defaults), and at most 200 names are added per list, counted after filtering. `policy.json` in the fixtures covers these cases.
- `includeBodies` applies only while the user has body recording switched on in the popup.
- Fields with a wrong type are ignored and the default is used.
- The bundle's `policy` holds what was actually applied.

| field | default | |
|---|---|---|
| `includeConsole` / `includeNetwork` / `includeElements` | `true` | |
| `includeBodies` | `false` | only with the popup body switch on |
| `includeElementText` | `true` | element texts in the element map |
| `redactCookies` | `true` | always on; cookie names stay, values are hidden |
| `redactAuthHeaders` | `true` | always on; `Authorization`, `X-Api-Key`, CSRF and every header whose name matches `SENSITIVE_NAME_PATTERN` in `src/lib/defaults.ts` (`token`, `secret`, `key`, `auth`, `session`…), except `Keep-Alive`, `Access-Control-Allow-Credentials`, `WWW-Authenticate`, `Proxy-Authenticate`; the scheme (`Bearer`) stays |
| `redactHeaders` | `[]` | extra headers to hide, added |
| `redactQueryParams` | token, code, key, jwt, sid… | added to the defaults; plus every parameter whose name matches the header pattern; also applies to URL fragments and the `Location`, `Referer`, `Origin`, `Content-Location` headers |
| `redactBodyKeys` | password, token… | added to the defaults; plus always keys containing `pass`, `pwd`, `secret`, `token`, `otp`, `cvv`, `card`, `auth`, `key`, `session` (case insensitive) |
| `maxBodyBytes` | 64 KiB | |
| `windowMs` | 2 min | how far back to look |

Bodies are redacted by key in JSON, form-urlencoded and multipart (per field, files as `[file]`), including nested JSON. A body that was truncated or cannot be parsed (text, HTML, XML, broken JSON, a bare token) is replaced with `[body omitted: truncated]` or `[body omitted: unparsed]`. `maxBodyBytes` truncates the redacted result.

The reply should arrive within 300 ms. The app waits at most 1 s and then saves the screenshot without context.

The app sends the request to every connected browser with `protocol` 1. It accepts only a bundle whose `page.geometry` (`screenX`, `screenY`, `outerHeight` scaled by `windowBounds.width / outerWidth`) matches `windowBounds` within 8 points, and treats other replies as declines. A bundle without `geometry` is rejected when `windowBounds` was given.

### Recording

While the app records a video of a browser window, the extension streams where page elements are, so a video annotation can stick to an element (ADR 0007 in the `screenshot-note-project` repository). The protocol stays 1: the extension announces the feature `record` in its `hello`, and the app sends `record.*` only to a connection that announced it. An older app never sends them and gets the video context through `capture.request` as before (the context of a video always comes that way, also from new apps). An older extension drops `record.*` as unknown messages.

- `record.start { id, target?, policy?, intervalMs? }`: `target` and `policy` as in `capture.request`. The extension tracks the active tab of the target window and follows it when another tab of the window holding the tracked tab becomes active. `intervalMs` defaults to 150 and is clamped to 50–1000.
- `record.stop { id }` → `record.result { id, track }`. A `record.stop` with an unknown `id` (never started, replaced, dropped) gets `record.error` `disabled`.
- `record.error { id, code, message }`: `disabled` (nothing is recorded right now, or the policy has `includeElements: false`), `no-tab`, `internal`. After `record.start` it comes right away; the extension never sends `too-large`, it trims the track instead.
- One track at a time: a new `record.start` replaces the running track (the old one is discarded without a reply). A lost connection, a new `hello` or recording switched off in the extension discard it too. A closed tab ends it; `record.stop` then returns what was recorded until then.
- `includeElementText: false` leaves `text` and `name` out of the track, like the screenshot map.
- The app sends `record.start` when the recording starts (before the countdown) and `record.stop` after it ends, and waits at most 2 s for `record.result`.

```jsonc
{
  "format": "screenshot-note-track", "version": 1,
  "intervalMs": 150,
  "elements": { "e1": { "selector", "tag", "role?", "name?", "text?", "segment": 0 } },
  "frames": [
    { "t": 0, "segment": 0, "scroll": [x, y], "geometry": { /* PageGeometry without scrollX/Y */ },
      "rects": { "e1": [x, y, w, h] }, "gone": ["e2"] },
    { "t": 5200, "segment": 0, "hidden": true }
  ],
  "trimmed": { "frames": 0, "elements": 0 }
}
```

- `t`: whole milliseconds since the extension received `record.start` (`Date.now()` of the worker and the page; `performance.now()` stands still while the computer sleeps), never decreasing.
- A rect is in CSS pixels of the document (`getBoundingClientRect` plus scroll), one decimal. Scrolling therefore changes only `scroll` and the elements that really move (sticky, fixed, inner scrolling).
- A frame is a delta against the previous state of its segment: `rects` sets, `gone` removes. `geometry` comes on the first frame of a segment and when it changes, `scroll` only when it changes. A frame is made only on a change and at most once per `intervalMs` (scroll and resize listeners, `ResizeObserver`, `IntersectionObserver`, `MutationObserver` on style and class, a check every second without events; the DOM is never walked per frame).
- Keys match `^e[1-9][0-9]{0,5}$`, come from a `WeakMap<Element, string>` and the counter never restarts within a track: the same element keeps its key. `selector`, `tag`, `role`, `name` and `text` are computed once, at first sight, as in the screenshot map.
- `rects` holds only elements intersecting the viewport, at most 300 per frame, chosen by the same rules as the screenshot map (tag, role, size, style) with two differences: there is no occlusion check (an element under an open modal stays), and over 300 elements the order is the order in which the page track first saw them, not document order, so elements added to the page later come last. An element that leaves the viewport goes to `gone`.
- Every new document that joins the track (navigation, restore from the back/forward cache, the first visit of another tab) starts a new `segment` (+1). Its first frame is full and keys do not carry over.
- A hidden tab (`visibilitychange`, `pagehide`, another tab of the window active) sends `hidden: true`, which resets the state; the next frame is full. A document whose tab is active again keeps its keys: it stays in its segment when no other document joined meanwhile, otherwise it continues under the next segment number (segments never decrease), and the dictionary keeps the segment where the element was first seen. If a frame with new elements of that document arrived after the switch (and was not stored), it joins as a new document instead.
- Limits: at most 5 000 elements in the dictionary and 32 MiB (UTF-8) per track (ADR 0009). Over the limit the extension drops new elements (and their rects) or, after the first frame that does not fit, all further frames, and counts them in `trimmed`. The model of 60 s of constant scrolling of `docs/test-pages/record-track.html` in `tests/record-track.test.ts` gives about 70 KB. Measured over 10 minutes of scrolling at 300 px/s: the test page 0.6 MB, a long Wikipedia article 8.7 MB (it reached the 5 000 elements first, 1 897 later ones were dropped); 280 elements moving in every frame 31 MB. Heavier motion for the whole 10 minutes exceeds the limit and loses the end of the track.
- `docs/test-pages/record-track.html` describes a manual check of the track against the real rects with the dev host (`kill -USR2`).
- `docs/fixtures/record-track.json` is a copy of the ADR fixture; `record-result.json` and `record-error.json` are generated like the other fixtures.

### Pages of a video

The context of a video covers every page seen in the recorded window (ADR 0013 in the `screenshot-note-project` repository). The protocol stays 1: both sides announce the feature `pages`, and the app sends `pages.*` only to a connection that announced it. Without it the context describes the page open at the end, as before.

- `pages.start { id, target?, policy? }`: before the countdown, `target` and `policy` as in `capture.request`; only `includeConsole` and `includeNetwork` of the policy matter here. It does not depend on `record.*`. There is no reply: a recording that could not start shows as a bundle without `pages`.
- `capture.request` with `recording: { id, startedAt, durationMs }` ends it. `startedAt` is the first frame of the video (epoch ms), `durationMs` its length. The reply is an ordinary `capture.result` whose bundle has `recording` and `pages` (always both or neither). An unknown `id`, an invalid `recording`, or a video in which no readable page was seen gives the same reply as without `recording`. Such a bundle has no `elements`.
- `pages.stop { id }` discards the recording (cancelled or failed). A new `pages.start`, a new `hello`, a lost connection, recording switched off in the extension and a restart of the service worker discard it too.

```jsonc
"recording": { "startedAt": 1798452000000, "durationMs": 30000 },
"pages": [ { "id": "page_3", "url", "title", "visible": [[12000, 15000], [20000, 24000]],
             "summary": { "consoleErrors", "consoleWarnings", "uncaughtErrors", "failedCount", "requestCount" } } ],
"console": [ { …, "pageref": "page_3" } ],
"har": { "log": { "pages": [ { "id": "page_3", … } ], "entries": [ { "pageref": "page_3", … } ] } }
```

- A page is one document at one address. A new load is a new page. A change of address without a load (`history.pushState`, a hash) is a new page only when the path or a hash route (`#/…`, `#!…`) changes; a change of parameters or of an anchor updates the address of the page. Coming back to a page adds a span to `visible`.
- `visible` holds spans `[from, to)` in whole milliseconds of the video; spans never overlap. The recorded window is followed, so switching a tab changes the page. A page the extension cannot read (`chrome://`, the Chrome Web Store, the browser's error page) is a gap.
- `time` in the console and `startedDateTime` in the HAR stay absolute; the time in the video is `time - recording.startedAt`.
- A console entry belongs to the page visible when it was written, a request to the page visible when it started, and the request that loaded a document to that document's page. Entries of background tabs and from outside the video are left out. Another site is judged by the entry's own page.
- `pages` are in order of first appearance with ids `page_1` to `page_500`; later pages are left out and counted in `trimmed.pages`. `pages[].summary` and `summary` (their sum) describe the full data of a reduced bundle.
- `page` is the page open when the video ended, so a reader without `pages` shows what it does today. Its `geometry` is the browser window when the recording started, with zero `innerWidth`, `innerHeight` and `devicePixelRatio`.
- `docs/fixtures/pages-timeline.json` is the input of the golden example `pages-bundle.json`.

## Bundle

```jsonc
{
  "format": "screenshot-note-context", "version": 1,
  "capturedAt": "ISO", "extensionVersion": "0.1.0",
  "page": { "url", "title", "userAgent", "language", "geometry": { … } },
  "policy": { … },                 // what was actually applied
  "summary": { "consoleErrors", "consoleWarnings", "uncaughtErrors", "failedRequests": [ … ], "requestCount" },
  "console": [ ConsoleEntry | ErrorEntry ],
  "har": { "log": { … } },          // HAR 1.2, opens in DevTools
  "elements": [ { "selector", "tag", "role?", "name?", "text?", "rect": {x,y,width,height}, "depth" } ],
  "trimmed": { "bodies", "network", "console", "elements", "largeBodies?", "pages?" }  // only for a reduced bundle
}
```

Redaction happens in the extension before sending. Unredacted data never leaves the extension.

### Size limits

- The bundle has a hard cap of 16 MiB in UTF-8 bytes (`MAX_BUNDLE_BYTES` in `src/lib/capture.ts`).
- When it is larger, the extension reduces it: first it drops bodies from the largest (replaced with `[body omitted: size limit]`, counted in `trimmed.largeBodies`), and if that is not enough, all bodies. Then the oldest network and console entries by a shared time cutoff, and only if it still does not fit, elements. A reduced bundle has `trimmed: {bodies, network, console, elements, largeBodies?}` (whether all bodies were dropped and how many entries were dropped) and the actual `includeBodies` in `policy`. `summary` always describes the full, unreduced data.
- When it does not fit even without entries (for example a huge page title), the reply is `capture.error` with code `too-large`.
- Native Messaging: the bridge rejects extension → host messages over 64 MiB, and the app socket has the same limit. Host → extension messages over 1 MiB are dropped (Chrome's limit). The 16 MiB cap and the 32 MiB of an element track are below both.
- While a video is recorded the worker keeps its console and network whole, without the time and count limits, at most 32 Mi characters; then the oldest entries are dropped.
- The content script keeps at most 8 Mi characters of page entries, a single event at most 4 Mi characters.

## Mapping elements onto the screenshot

The extension sends `rect` in CSS pixels of the viewport and `geometry`. The app knows the screenshot rectangle `R` (global points) and the screen's `backingScale`.

```text
zoom        = geometry.devicePixelRatio / backingScale      // page zoom
contentLeft = geometry.screenX * zoom                       // macOS has no side borders
contentTop  = (geometry.screenY + geometry.outerHeight) * zoom - geometry.innerHeight * zoom
screenRect  = (contentLeft + x*zoom, contentTop + y*zoom, width*zoom, height*zoom)
imageRect   = (screenRect - R.origin) * imageScale
```

- `backingScale` is the scale of the display holding most of the browser window (Chrome reports `devicePixelRatio` for it), not necessarily the display of the screenshot.
- When the app knows the browser window from WindowServer, it uses it instead of `screenX` and `outerHeight`: `contentLeft = window.x`, `contentTop = window.maxY - innerHeight * zoom`.
- DevTools docked at the bottom or a side panel break the calculation. The app can use the `AXWebArea` of the browser window from the Accessibility API, which has the exact content position.
- Pinch zoom: `x' = (x - visualViewport.offsetLeft) * visualViewport.scale`, the same for y.
- Elements are clipped to the viewport; empty ones and those fully outside are skipped. `devicePixelRatio` 0 (fallback geometry without a content script) means no element map.
- Test page: `docs/test-pages/element-map.html`.
