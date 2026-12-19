# Publishing Cookie Sync

Everything the two stores ask for, ready to paste. Both need the owner's own developer account; nothing here can be
done without it.

## Chrome Web Store

**One-time:** register at <https://chrome.google.com/webstore/devconsole> (Google account, one-time fee of 5 USD).

**Each release:** upload `cookie-sync-extension-vX.Y.Z.zip` from the GitHub release (Items → New item / Package → Upload new package).

### Store listing

- **Name:** Cookie Sync
- **Summary (132 chars max):** Keeps logins in sync between your own browsers through your own server, end-to-end encrypted.
- **Category:** Productivity → Tools
- **Language:** English
- **Icon:** `extension/icons/icon128.png`
- **Screenshots (1280×800):** made from `docs/popup-light.png` and `docs/popup-clear-dark.png`
- **Homepage:** https://enrzh.github.io/cookie-sync/
- **Support:** https://github.com/enrzh/cookie-sync/issues

**Description:**

> Sign in once, stay signed in everywhere. Cookie Sync keeps the logins of your own browsers in sync: Chrome on your
> laptop, Chrome on your desktop, Brave, Edge, Firefox.
>
> • Your server, not ours: you run a tiny server (a 5 MB Docker image) on your NAS, a VPS or a Raspberry Pi. There is no
>   cloud service and no account.
> • End-to-end encrypted: cookies are encrypted in the browser (AES-256-GCM) before they leave it. The server only sees
>   random-looking ids and ciphertext.
> • Signing out syncs too, and one click clears a site in every synced browser.
> • Banks, payment providers, Google and Apple are never synced; add your own sites to the list.
> • Open source (MIT): https://github.com/enrzh/cookie-sync

### Privacy tab

- **Single purpose:** Keeps the cookies (logins) of the user's own browsers in sync through the user's own server.
- **Permission justifications:**
  - `cookies`: read the cookies of visited sites and write the ones that come from the user's other browsers; this is the whole function of the extension.
  - `storage`: keep the server address, sync code, exclusion list and sync state in the browser.
  - `alarms`: wake up every 30 seconds to receive changes from the user's other browsers.
  - Host permission `<all_urls>`: cookies can only be read and written for sites the extension has access to; logins on any site the user visits are synced, except the excluded ones.
- **Remote code:** No, the extension runs only its own packaged code.
- **Data usage:** collects *Authentication information* and *Website content* (cookies). Check all three certifications: not sold, not used for unrelated purposes, not used for creditworthiness.
- **Privacy policy URL:** https://enrzh.github.io/cookie-sync/privacy.html

## Firefox (addons.mozilla.org)

Signing makes the add-on install permanently in release Firefox. Unlisted signing is enough for that: it is not shown
on the store, and Mozilla signs it automatically, usually within minutes.

**One-time:**

1. Create an account at <https://addons.mozilla.org/developers/>.
2. Developer Hub → *Manage API Keys* → generate. You get a JWT issuer and a JWT secret.
3. In GitHub: repository *Settings → Secrets and variables → Actions*, add `AMO_JWT_ISSUER` and `AMO_JWT_SECRET`.

From then on every release signs the Firefox version and attaches `cookie-sync-firefox-vX.Y.Z.xpi`; open that file in
Firefox to install it. To sign locally instead:

```bash
WEB_EXT_API_KEY=<issuer> WEB_EXT_API_SECRET=<secret> bun run sign:firefox
```

The data collection permissions Firefox shows at install (`websiteContent`, `authenticationInfo`) are declared by
`scripts/build-firefox.ts`.
