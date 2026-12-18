# Changelog

## 1.2.0

- Firefox support (desktop, version 140 or later). The same sources run in Chrome and Firefox; `bun run build:firefox` writes the Firefox version (only `manifest.json` differs) to `dist/firefox`, and releases include it as a zip. A Chrome browser and a Firefox browser that share a sync code keep each other signed in, both ways.
- Records written by Firefox use the same ids and fields as Chrome's, so last-write-wins works across browsers and 1.0.0 and 1.1.0 installs read them unchanged.
- In Firefox, only the default cookie store is synced. Partitioned cookies (Total Cookie Protection and CHIPS), container tabs, private windows and first-party isolated cookies stay in Firefox. Chrome's partitioned cookies are still synced between Chromium browsers, and Firefox skips them.
- Firefox: the popup notices when the add-on has no access to websites (Firefox lets you switch it off) and offers an Allow access button. Sync stops with an error until access is back, then catches up. Chrome behaves as before.
- Firefox: Disconnect in the popup asks for a second press instead of a confirmation dialog, which Firefox may not show in toolbar popups.
- `firefox.com`, `mozilla.org` and `mozilla.com` are on the default exclusion list (Mozilla accounts sign Firefox itself in, like Google does for Chrome). This also applies to existing installs; you can remove them in the popup.
- Fixed: a cookie the browser refused with an immediate error (rather than a rejected promise) could stop the sync from moving past that record.
- Compatible with 1.0.0 and 1.1.0: same protocol, key derivation, record format, storage and database. Chrome manifest unchanged apart from the version.

## 1.1.0

- No built-in default server. You enter your server URL in the popup before starting.
- Docker Compose: bind address and port come from environment variables and default to `127.0.0.1`.
- Editable list of sites that are never synced, including a "never sync this site" shortcut for the current tab.
- Status view in the popup (state, number of synced cookies, last check, errors, notes).
- Pause and resume toggle.
- Optional multiple sync spaces on one server (`MAX_SPACES`, default 1).
- Toolbar badge: `!` on errors, `off` while paused.
- Fixed: a login or logout made just before closing the browser was overwritten by the older synced state on the next start.
- Fixed: disconnecting and re-joining with the same code could let a stale request overwrite the new sync position.
- Fixed: an invalid stored code left the extension unresponsive.
- Fixed: pending cookies of a site were still sent after the site was added to the exclusion list.
- Server: `MAX_SPACES` now defaults to 1 in the code as well (was 3 outside Docker Compose); no stack traces in error responses; request and long-poll limits; `HOST` and `MAX_ROWS` settings.
- Compatible with 1.0.0: same protocol, record format and database; browsers on either version can sync with each other.
- Unit tests; `bun run test:unit`, `bun run test:e2e`, `bun run test`.
- Icons.
- Open-source release: README, license (MIT), security and privacy notes, CI and release workflows.

## 1.0.0

- Initial version: end-to-end encrypted cookie sync between Chromium browsers through a self-hosted Bun + SQLite server.
- HKDF-derived auth token, AES-GCM encryption and HMAC record ids from one 32-byte sync code.
- Join rules for sites logged in on both sides, deletion guards (hold-back, mass-clear protection), tracking and bot-check cookie filter.
