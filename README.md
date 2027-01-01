# Cookie Sync

[Add to Chrome](https://chromewebstore.google.com/detail/cookie-sync/kmfhakohhkflblegoackcgackjphpaam) · [Website](https://enrzh.github.io/cookie-sync/) · [Download](https://github.com/enrzh/cookie-sync/releases/latest)

Keeps you signed in across your own browsers: Chromium browsers (Chrome, Edge, Brave and others) and Firefox on the desktop. Cookies are encrypted in the browser before they leave it, and stored on a small server that you run yourself.

- `extension/`: the extension (Manifest V3, no dependencies). Chrome loads this folder as it is; for Firefox, `bun run build:firefox` writes a copy with a Firefox manifest (see [Install in Firefox](#install-in-firefox))
- `server/`: sync server (Rust + SQLite, one small binary), a Dockerfile and a Docker Compose file
- `test/`: unit tests and an end-to-end test with real browser profiles

Cookie Sync is a personal tool. There is no hosted service, no account system and no telemetry. If you do not want to run a server, this is not for you.

## How it works

```
 Browser A                         Your server                        Browser B
 +-----------------+           +------------------+           +-----------------+
 | cookie changes  |  HTTPS/   | opaque id        |  HTTPS/   | apply cookie    |
 | -> encrypt  ----+--HTTP---> | timestamp        | <--HTTP---+-- decrypt       |
 |    (AES-GCM)    |           | ciphertext       |           |                 |
 +-----------------+           +------------------+           +-----------------+
        ^                      cannot read cookies                    ^
        +------------------ same 32-byte sync code -------------------+
```

When you start syncing, the extension creates a random 32-byte key. This is the sync code. Everything else is derived from it with HKDF-SHA256:

| Derived value | Used for |
|---|---|
| auth token | Bearer token sent to the server. The server stores only its SHA-256 hash to identify your "space". |
| encryption key | AES-256-GCM. Each cookie record is encrypted with a random 96-bit IV; the record id is bound in as associated data. |
| id key | HMAC-SHA256 over a cookie's identity (domain, path, name, partition), so the server sees a stable but opaque record id. |

Each cookie (and each deletion) is one record: `id`, a timestamp and the ciphertext. Browsers push changes after about a second and keep a long-poll request open (the server holds it for up to 20 seconds) to receive changes from the others. An alarm wakes the extension every 30 seconds in case the browser has stopped its background worker. When two browsers change the same cookie, the later timestamp wins.

The sync code you copy has the form `<server URL>#<key>`, so a second browser needs nothing else.

## What is synced, and what is not

Synced: cookies, including session cookies, HttpOnly and Secure cookies and partitioned cookies, with their attributes (domain, path, SameSite, expiry).

Never synced:

- Anything that is not a cookie: localStorage, IndexedDB, service workers, tokens kept in page storage. Sites that keep your login there will not follow you.
- Incognito and private windows (the extension is not allowed in them).
- In Firefox: cookies of container tabs, partitioned cookies (Firefox's Total Cookie Protection keeps every third-party cookie in a partition per site; Chrome has no counterpart) and cookies isolated by first-party isolation. Only Firefox's default cookie store is synced. Chrome's partitioned cookies are still synced between Chromium browsers; Firefox leaves them out.
- Sites on the exclusion list. The default list covers Google and YouTube, Mozilla (`firefox.com`, `mozilla.org`, `mozilla.com`, where Mozilla accounts live), Apple and iCloud, PayPal, a number of German banks and brokers, and `localhost` and `127.0.0.1`. Google binds sessions to the device and manages Chrome's own sign-in, so copying them tends to sign you out everywhere; Mozilla accounts are what Firefox signs in to for Firefox Sync, and are left out for the same reason. This also means logins on other `mozilla.org` sites (MDN, Bugzilla, add-ons) are not synced unless you remove the entry. You can edit the list in the popup. See `DEFAULT_EXCLUDE` in `extension/lib.js` for the exact default.
- Tracking cookies and bot-check cookies that only work for the browser that earned them (for example `_ga`, `_fbp`, `cf_clearance`, `__cf_bm`, `datadome`). The pattern is `SKIP` in `extension/lib.js`.

## Behaviour you should know about

**Joining.** The first browser ("Start syncing") uploads its cookies. A browser that joins later compares site by site. For a site that has logins on both sides, the whole site is taken from one side, because mixing two sessions usually breaks both. The side with more HttpOnly cookies wins (a guess at "signed in"); on a tie the server's copy wins. Cookies on a site that the other side does not have are added. Local cookies that the server does not have for a site it already knows are removed from the joining browser. When the joining browser wins a site, the other browsers' cookies of that site that it lacks are deleted everywhere. Visiting a site signed out can be enough to win (anonymous HttpOnly cookies count), so this can sign the others out of that site. If a join would delete the others' cookies on 5 or more sites, it deletes nothing: on those sites both sets are kept and the popup says so.

**Deletions.** Signing out of a site (an explicit cookie removal) is shared, so you are signed out everywhere. Two guards exist:

- Deletions are held back for 3 seconds before they are sent.
- If cookies of 5 or more sites are removed together, each within 10 seconds of the previous one (what "clear browsing data" looks like), they are treated as a local clean-up: the deletions stay in this browser and the others keep their cookies. The popup shows a note when this happens. What happens next is set under **When browsing data is cleared** in the popup: by default the cleared cookies come back in this browser on its next start, or when another browser changes them, since the others still have them. *Keep them away from this browser* stops that until you sign in to that site here again. *Clear them in all synced browsers* shares the deletions like any sign-out.

Cookies that merely expire or are evicted are not shared as deletions.

**Coming back online.** A browser that has been offline or asleep for more than 2 minutes first takes the other browsers' newer state, then shares its own changes. On a site another browser changed meanwhile, it takes the other browsers' cookies, also in place of its own changes there (a cookie only it has is kept and shared); its changes on other sites are shared. Session cookies (no expiry date) that this browser had are not brought back after a browser restart, since closing the browser ended that session. Session cookies it never had, such as a login in another browser while this one was closed, are taken like any other cookie.

**Clearing one site.** The popup shows the website of the open tab with its number of cookies. **Clear cookies** deletes all of that site's cookies in this browser after a confirmation; if the site is synced, your other browsers delete them too, so it signs you out of that site everywhere. To clear a site only in one browser, put it on the exclusion list first (the site card's **Never sync** button).

**Settings backup.** Under **Back up or import settings** the popup exports the never-synced list and the setting for cleared browsing data as JSON, and imports it again: **Add sites** only adds, **Replace settings** makes this browser match the backup. Both are offered after the popup has shown what would change. Saving and opening a file is offered in Chrome; in Firefox, which closes the popup when a file dialog opens, copy and paste the text. The backup holds no sync code, server address or cookies.

**Pausing and disconnecting.** Pause stops sending and receiving without forgetting the code. On resume (and when Firefox loads the temporary add-on again), a cookie changed in this browser meanwhile is kept and shared, unless another browser changed the same cookie, which then wins; a synced cookie deleted here meanwhile comes back. If the server cannot be reached at that moment, this comparison is retried every 30 seconds until it can. Disconnect forgets the code and local sync state; cookies already in the browser stay as they are. Neither deletes anything on the server.

## Security model

- The server and anyone on the network path can see: how many records exist, their opaque ids, timestamps, ciphertext sizes, your IP address and when each browser syncs. They cannot read cookie names, domains or values.
- **The sync code is a master password for your logins.** Whoever has it can decrypt every synced cookie and use those sessions. Treat it like a password manager master password. Do not paste it into chats or notes.
- The code is stored unencrypted in the extension's local storage in each browser profile, like the cookies themselves.
- A malicious or compromised server cannot read or forge records, but it can withhold, delete or roll back records to an older version, and it can refuse service.
- The server does not authenticate anything except "knows the token". Anyone who obtains the token (which is derived from the code) can read ciphertext and write records.
- Records are authenticated, so a record that fails decryption is dropped by the receiving browser. Someone who has the token but not the key could still overwrite valid records with garbage and cause logins to be lost until the next change.

### HTTP versus HTTPS

The server speaks plain HTTP. The cookies inside are encrypted either way, but over plain HTTP the bearer token and metadata are visible to anyone on the path, and the token lets them read ciphertext and overwrite records. So:

- Run the server on a private network, such as a VPN or tailnet, and bind it only to that address; or
- Put a TLS reverse proxy (Caddy, nginx, Traefik) in front of it and use an `https://` server URL.

Do not expose the plain HTTP port to the internet.

### Limits of this approach

- **Sessions bound to a device.** Some sites tie a session to IP address, TLS fingerprint, user agent or a device key. Copying cookies to another machine will not work there, or will sign you out.
- **Risk of account flags.** The same session showing up from several browsers or IPs can trigger a re-login, a security check or, rarely, a temporary lock. Exclude important accounts (banking, email, anything you cannot afford to have flagged). Use at your own risk.
- **Session cookies** have no expiry; they are synced while the browsers run but may be dropped by one browser on restart.
- **No open window, no sync.** Chrome on macOS keeps running after its last window is closed, but soon shuts that profile down, extensions included. Sync stops until a window is opened again, then it catches up within seconds.
- A site that rotates its session cookie on every request can cause a lot of sync traffic or races between browsers. Add such sites to the exclusion list.
- Clocks: conflicts are decided by timestamps from the browsers. A change a browser makes after it has taken in another browser's change always counts as the later one, whatever its clock says. Changes made in two browsers before either saw the other's are decided by the clocks: the server caps timestamps at 5 seconds in the future, but a browser whose clock is behind can lose such a conflict unfairly.
- The server keeps at most 50,000 records per space (`MAX_ROWS`). Records are never removed: every cookie that was ever synced, and every deletion, keeps one, so a space only grows. When it is full, changes to cookies it already has still sync, but new cookies do not; the extension shows a note saying so. Raise `MAX_ROWS`, or start over as described under [Reset](#reset).
- A browser can refuse a cookie another browser accepted: Chrome refuses a non-Secure cookie while a Secure one of the same name covers it, some characters (Firefox accepts a tab in a value, Chrome does not), and more than 180 cookies for one site. Such a cookie is skipped in that browser without a message; that browser keeps its previous cookie of that name and tries again on the next change, browser start or resume.
- By default, cookies removed by "clear browsing data", by a cookie cleaner that clears many sites at once, or by "delete cookies on exit" come back from the other browsers on the next start or the next change elsewhere (see **When browsing data is cleared** to change that). A cleaner that removes one site at a time is taken for sign-outs, which are shared.

## Install the extension

Any Chromium-based browser from version 120 works (Chrome, Chromium, Edge, Brave, Vivaldi, and similar), and Firefox from version 140 on the desktop. Safari and mobile browsers are not supported. A Chromium browser and Firefox can share one sync code.

### Chrome and other Chromium browsers

Install from the [Chrome Web Store](https://chromewebstore.google.com/detail/cookie-sync/kmfhakohhkflblegoackcgackjphpaam).

For manual installation, follow these steps.

1. Download `extension/` from this repository, or the zip from the latest release.
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`) and turn on Developer mode.
3. Click Load unpacked and choose the `extension` folder. Keep the folder where it is; the browser loads it from there.
4. Pin the Cookie Sync icon if you want to see it.

For manual installs, Chrome may prompt you to disable developer mode extensions.

### Install in Firefox

Firefox gets its own package: the files are the same, only `manifest.json` differs (Firefox runs the background script as an event page and needs a fixed add-on id; Chrome reports an error for Firefox's background key, so one manifest can't serve both). Take `cookie-sync-firefox-<version>.zip` from the latest release, or build it from this repository with `bun run build:firefox` (writes `dist/firefox`).

The release package is not signed by Mozilla. Release and Beta versions of Firefox only install signed add-ons, so there:

1. Open `about:debugging`, click **This Firefox**, then **Load Temporary Add-on**.
2. Choose the zip (or `manifest.json` in an unpacked copy).

A temporary add-on is removed when Firefox quits, and you load it again the same way after each restart. Tested with Firefox 162: its settings and sync code survive a restart and reload, so it carries on syncing without joining again; while it is not loaded, nothing is synced. Pressing **Remove** in `about:debugging` is different: treat that as uninstalling, and expect to join again.

To keep it installed permanently you have two options:

- **Sign it yourself as an unlisted add-on.** Upload the zip on [addons.mozilla.org](https://addons.mozilla.org/developers/) (free developer account) and choose **On your own** (self-distribution). It goes through automated validation, is signed (this can take up to 24 hours) and is not listed on the site; you then download the signed file from the version's page in My Add-ons and install it. AMO only signs an add-on id for the account that first used it, so if `cookie-sync@enrzh.github.io` (set in `scripts/build-firefox.ts`) is taken, use an id of your own.
- **Use Firefox Developer Edition, Nightly or ESR** and set `xpinstall.signatures.required` to `false` in `about:config`. Then you can install the zip permanently (`about:addons`, gear menu, **Install Add-on From File…**). Release and Beta Firefox ignore that setting.

Cookie Sync needs access to all websites to read and write cookies. Firefox 162 granted it when the add-on was loaded; if your Firefox does not, or if you take it away later (in `about:addons`, on the add-on's Permissions tab), sync stops and the popup shows an **Allow access** button.

Firefox limits:

- Only the default cookie store is synced: not container tabs, not private windows (the add-on is not allowed there).
- With first-party isolation turned on (`privacy.firstparty.isolate`, used by some hardening setups), cookies can't be synced; the popup says so.
- Partitioned cookies are not synced, in either direction (see above).
- Disconnect in the popup asks for a second press instead of a confirmation dialog.

## Run the server

You need to choose where it runs. A small always-on machine (a home server, NAS, Raspberry Pi, VPS) is typical. Data is a single SQLite file. The server is one small program written in Rust, with SQLite built in; it needs nothing else installed.

### Docker Compose

```bash
cd server
docker compose up -d --build
```

The compose file builds a small image from `server/Dockerfile` (a static binary on a distroless base, running as a non-root user with a read-only file system) and stores data in `./data`. By default it listens on `127.0.0.1` only, so to reach it from other devices set `BIND_ADDR` to the address of your VPN interface (or put a TLS reverse proxy in front). Copy `server/.env.example` to `server/.env` and adjust:

| Variable | Default | Meaning |
|---|---|---|
| `BIND_ADDR` | `127.0.0.1` | Host address the port is published on |
| `HOST_PORT` | `8092` | Host port |
| `MAX_SPACES` | `1` | How many separate sync codes ("spaces") the server accepts |
| `SYNC_UID` / `SYNC_GID` | `1000` / `1000` | Container user; must be able to write `./data` |

### Prebuilt binary

Releases after 1.2.0 include static Linux binaries for x86_64 and arm64 (`cookie-sync-server-<version>-x86_64-unknown-linux-musl.tar.gz` and `…-aarch64-unknown-linux-musl.tar.gz`). They run on any Linux distribution, including a Raspberry Pi with a 64-bit system.

```bash
tar -xzf cookie-sync-server-*-x86_64-unknown-linux-musl.tar.gz
mkdir -p data
DATA_DIR=./data PORT=8092 ./cookie-sync-server-*/cookie-sync-server
```

### From source

With a Rust toolchain (stable, `cargo`):

```bash
cd server
cargo build --release
mkdir -p data
DATA_DIR=./data PORT=8092 ./target/release/cookie-sync-server
```

`bun run server` from the repository root does the same with `DATA_DIR=./server/data`.

### Settings

Create the data directory first. Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `DATA_DIR` | `/data` | Directory for `sync.db` |
| `PORT` | `8080` | Listening port |
| `HOST` | `0.0.0.0` | Listening address; set `127.0.0.1` when a reverse proxy runs on the same machine |
| `MAX_SPACES` | `1` | How many separate sync codes ("spaces") the server accepts |
| `MAX_ROWS` | `50000` | Records kept per space |

Check that it runs: `curl http://your-server:8092/alive` should print `ok`. `cookie-sync-server --health` does the same check against the `PORT` (and `HOST`) it is given and exits with 0 or 1, for container health checks and monitoring.

### Moving from the Bun server

Up to version 1.2.0 the server was `server/server.ts`, run with Bun. The Rust server is a drop-in replacement: same protocol, same settings, same database. Stop the old server and start the new one on the same data directory (the same `DATA_DIR`, or the same `./data` next to the compose file). It opens the existing `sync.db` and continues where the old one stopped; browsers keep their sync code and notice nothing, apart from a failed request or two while the server restarts. With Docker Compose, replace `docker-compose.yaml` with the new one and run `docker compose up -d --build`.

Going back works the same way: the old `server.ts` opens a database the new server wrote. Extensions 1.0.0 to 1.2.0 work with either server.

## Connect your browsers

1. In **one** browser (the one signed in to most of your sites), open Cookie Sync, enter the server URL (for example `http://your-server:8092`) and press **Start syncing**.
2. Press **Copy sync code**.
3. In every other browser, install the extension, paste the code into the field and press **Join**.
4. Reload open tabs.

Start syncing on one browser only. If you press "Start syncing" in a second browser you create a second, separate space (or get "server full"), not a shared one.

## Reset

Lost the code, or it leaked:

1. Press **Disconnect this browser** in every browser.
2. On the server stop it, delete `data/sync.db*`, start it again.
3. Start again from one browser and join the others.

If the code leaked, also sign out of the affected sites (or change passwords where it matters): session cookies that were synced stay valid on the site until you do, and the old code could have been used to read them.

## Development and tests

```bash
bun run test:unit   # pure functions: crypto, cookie identity, filters; the server's HTTP API and database
bun run test:e2e    # real browser profiles, the real extension and server
bun run test        # both
cd server && cargo test   # the server's own tests
bun run test:soak   # randomized convergence test, several minutes (not part of test)
```

Both test commands build the server first with `cargo build --release` (fast when nothing changed), so they need a Rust toolchain; or point `SERVER_BIN` at a server binary. `SERVER_TS=<server.ts of an older release>` runs the server unit tests against that Bun server instead, which shows the two behave the same.

The end-to-end test launches Chrome for Testing (or Chromium) headless with `--load-extension`. Branded Google Chrome no longer allows that flag, so you need a Chrome for Testing build. Point `CHROME` at the binary, or let the test find one installed with `agent-browser`. If Firefox is installed (or `FIREFOX` points at its binary), it also runs a headless Firefox next to Chrome, driven through WebDriver BiDi, and checks sync in both directions; without Firefox that part prints `SKIP`. It uses local ports 18985 to 19003 and a temporary profile directory. Set `SYNC_SERVER=http://your-server:8092` to test against an existing server (this creates a space on it). Set `OLD_EXT` and `OLD_SERVER` to the extension folder and `server.ts` of an older release (1.0.0 to 1.2.0) to also run the compatibility checks; they run the old Bun server with Bun and swap it with the new server on the same database. It is not run in CI because the hosted runners do not provide such a browser.

The soak test (`test/soak.ts`) runs two Chrome profiles, Firefox if present, and a browser that joins late, all on one sync code, through random cookie changes, logins, races, bursts, mass clears, pauses, exclusions, restarts, a browser offline for over two minutes, a server restart and outage, and stopped service workers. After a quiet period it checks that every browser holds the server's cookies (apart from documented exceptions), that no change nobody raced was lost, that nothing is pending or failing, that the server holds no plaintext and that nothing loops. It prints its seed; `SEED=` replays a run, `OPS=` and `MINUTES=` set its size, `SKEW_MS=` runs one profile with a wrong clock, `FIREFOX=none` leaves Firefox out. `MODE=bulk` measures a first sync of 3,000 cookies and 20,000 old records, `MODE=limits` a full server. It uses local ports 19100 to 19199.

For Chrome there is no build step: edit `extension/` and press reload on `chrome://extensions`. For Firefox run `bun run build:firefox` and press Reload on the add-on in `about:debugging`.

## FAQ

**Does it work with Firefox or Safari?** Firefox on the desktop, yes, from version 140 (see [Install in Firefox](#install-in-firefox)). Safari and mobile browsers, no.

**Can I sync with a friend or family member?** Not recommended. Anyone with the code gets all of your logins. This is built for one person's own devices.

**Can I use one server for several people?** Only with separate sync codes (spaces), if the server allows more than one. Spaces do not share anything, but the server operator can see all of them (ciphertext only).

**A site logs me out after syncing.** It probably binds sessions to the device. Add it to the exclusion list in the popup.

**Does it sync my Google login?** No. Google, YouTube and similar are excluded by default and should stay that way.

**Is the server's data safe to back up?** Yes; it is a SQLite file and contains only ciphertext. Without the code it is useless.

**How do I update?** Replace the `extension` folder with the new version and press the reload button on the extension's card in `chrome://extensions` (in Firefox, load the new version in `about:debugging`, or install the new signed file). Restarting the browser is not enough: it keeps running the old background script. Update the server by replacing the binary (or `docker compose up -d --build` after pulling the new version) and restarting it; from 1.2.0 or earlier see [Moving from the Bun server](#moving-from-the-bun-server). Check the changelog for breaking changes.

## License

MIT, see [LICENSE](LICENSE). See also [SECURITY.md](SECURITY.md), [PRIVACY.md](PRIVACY.md) and [CONTRIBUTING.md](CONTRIBUTING.md).
