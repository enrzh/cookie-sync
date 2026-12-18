# Privacy

Cookie Sync has no telemetry, no analytics, no accounts and no hosted service. The extension talks to exactly one server: the one whose address you entered. Nothing is sent to the author.

## What the extension stores

In the extension's local storage (`chrome.storage.local`) of each browser profile: the server address, the sync code, the exclusion list, state needed for syncing (hashes and sequence numbers of synced cookies, pending changes), and the last status. Disconnecting removes the code and the sync state.

## What the server stores

In one SQLite file (`sync.db`):

- A hash of the auth token (the "space" id) and a counter.
- For each record: an opaque id, a timestamp, a sequence number and the ciphertext.

It cannot read cookie names, domains or values. It does not log request contents. As with any server, the machine and any reverse proxy in front of it may keep access logs with IP addresses and request times; that is under your control.

The number of records and their timestamps reveal roughly how many cookies you have and when they change.

## Permissions

The extension asks for `cookies`, `storage`, `alarms` and access to all sites (`<all_urls>`). Access to all sites is required to read and write cookies for any domain. Cookies are only sent to your server, encrypted. If you take the access to all sites away (Firefox allows this per add-on, Chrome as "site access"), syncing stops until you allow it again.

The Firefox version declares, in Firefox's data collection permissions, that it transmits website content and authentication information. That is the cookies, including sign-in sessions, which go to the server you entered, encrypted; they go nowhere else.

## Removing your data

Disconnect every browser, stop the server and delete `data/sync.db*`.
