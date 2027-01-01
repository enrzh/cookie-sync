# Changelog

## 1.5.1 (2027-01-01)

- New: search in the list of sites that are never synced. A full address also finds the entry that covers it.
- New: **Back up or import settings** in the popup, as JSON. Import shows what would change first, then adds the backup's sites or replaces the settings; an invalid backup changes nothing. The sync code, the server and cookies are never part of it.
- Clearer status: in sync, paused, connecting and not syncing each have their own colour, with the time of the last sync, changes still waiting and what happens next.
- Fixed: the never-synced list only takes valid host names. Anything else, such as a pasted cookie, is refused with a message and never exported; international names are stored the way cookies name them.
- Fixed: unsaved edits of the never-synced list were lost when the text field lost the focus.

## 1.5.0

- New: **When browsing data is cleared** in the popup. When this browser's cookies of 5 or more sites are deleted at once, choose: bring them back here at the next start (as before), keep them away from this browser until you sign in there again, or clear them in all synced browsers.
- Fixed: a login made in another browser while this one was closed was skipped at its next start if it used a session cookie. Only session cookies this browser had itself stay gone after a restart. The same flaw also lost session cookies changed elsewhere while a browser was paused or offline (the rare failure in the stress test).
- The TypeScript compiler now checks the extension's code (`bun run check`, also in CI); nothing changes in what runs.
- A nightly stress test runs 20 random multi-browser scenarios and the large-state test on GitHub.
- Ready for the stores: listing texts and permission notes in `store/README.md`, a privacy policy page, and releases sign the Firefox version once Mozilla API keys are set.

## 1.4.0

- New: the popup shows whether this browser is receiving ("live", or how long the server has been silent) and says "Not receiving: reconnecting…" when it is stuck for more than 2 minutes.
- Faster: a change reaches the other browsers in about 0.3 s instead of 0.8–1.1 s (it waits 0.2 s instead of 0.8 s for changes that come together).
- Faster: cookie changes are saved together instead of one by one: a burst of 300 cookies syncs in 0.6 s instead of 43 s.
- Lighter: only the parts of the state that changed are written. With many cookies, an idle browser wrote about 3 MB a minute; now a few bytes.
- Fixed: when the browser stopped the extension in the middle of comparing with the server, that comparison was only done again at the next browser start. It is now retried within 30 seconds.
- Tests: the stress test's check for readable text in the server's data no longer matches short words that turn up by chance in the encrypted text (about 1 run in 6).

## 1.3.2

Fixes from a randomized stress test (three browsers, Chrome and Firefox, restarts, outages, clock skew); each has an end-to-end test.

- Fixed: a synced logout could delete every cookie of the same name on that site (parent domain, other paths) and share that as further logouts.
- Fixed: joining could sign the other browsers out of many sites when this browser had visited them signed out. With 5 or more such sites, both sets are kept and the popup says so.
- Fixed: after more than 2 minutes offline, a browser's own changes on the same sites could leave it permanently different from the others.
- Fixed: with a clock behind the others, a browser's later change could be dropped by the server.
- Fixed: resuming after a pause replaced cookies changed during the pause with older synced copies; a cookie deleted while paused comes back.
- Fixed: resuming or taking a site back into sync while the server was unreachable never compared again until the next browser start.
- Fixed: sign-outs on 5 or more sites made one after another (also offline) were taken for "clear browsing data" and never shared. Only deletions that come in together count as a clean-up now.
- Fixed: a change that had already expired when it arrived left the older cookie in place.
- Fixed: a cookie the browser refused was later sent back to everyone in its older version.
- Fixed: every browser start rewrote all synced cookies (slow with thousands).
- Server: when the space is full (MAX_ROWS), it says how many new records it refused, and the popup shows a note. Older extensions ignore this.
- New: `bun run test:soak`, a randomized multi-browser stress test (`SEED`, `OPS`, `MINUTES`).

## 1.3.1

- Fixed: after the sync server restarted, a browser could keep sending but stop receiving until the next alarm, and in one case observed live until the extension was reloaded. Receiving now starts again 5 seconds after a failed request and right after any successful send, and a receiving request that makes no progress for 90 seconds is replaced by a fresh one.
- Tests: the server is restarted while both browsers wait for changes, after a 70-second outage and three times after short ones; both directions resume within seconds.

## 1.3.0

- New popup design: a status line with a coloured dot, the open website on a card of its own, the sync numbers at a glance, light and dark mode.
- **Clear cookies** for the open website: the popup shows how many cookies the site has and deletes all of them (synced or not, including tracking and partitioned ones) after a confirmation. If the site is synced, your other browsers delete them too within seconds, so you are signed out there everywhere; this is not taken for "clear browsing data". Sites on the exclusion list, and browsers that aren't set up, are cleared only here.
- The site card's **Never sync** button now also works the other way: for a site on the exclusion list it reads **Sync this site** and takes it off the list.
- Extension storage, protocol and record format are unchanged; 1.0.0 to 1.2.0 installs keep syncing with 1.3.0.

### Server
- The sync server is now written in Rust (`server/`, built with `cargo build --release`) instead of TypeScript for Bun. It is a drop-in replacement: same HTTP API, status codes, error messages, limits and long-poll timing, same settings (`DATA_DIR`, `PORT`, `HOST`, `MAX_SPACES`, `MAX_ROWS`), and the same `sync.db`. Point it at the data directory of the Bun server and it continues where that one stopped; the Bun server of 1.2.0 also opens a database the new server wrote. Extensions 1.0.0, 1.1.0 and 1.2.0 work with it unchanged.
- Docker Compose builds a small image from `server/Dockerfile` (static binary on a distroless base, non-root) instead of running `server.ts` in the Bun image. The health check uses `cookie-sync-server --health`, so the image needs no Bun or shell. The compose hardening is unchanged.
- Releases include static Linux server binaries for x86_64 and arm64 (musl) next to the extension zips, with SHA-256 checksums.
- The server handles SIGTERM and SIGINT itself and closes the database cleanly, also as the first process in a container.
- `server/server.ts` is removed. The server tests now run against the Rust server; `SERVER_TS=<server.ts>` runs the same tests against the old Bun server, and the compatibility mode of the end-to-end test (`OLD_EXT`, `OLD_SERVER`) still swaps the old Bun server and the new server on one database.
- CI runs `cargo fmt`, `cargo clippy`, `cargo test`, builds the Docker image and starts it with the compose hardening.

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
