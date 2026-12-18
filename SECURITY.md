# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting: on the repository page, go to the Security tab and choose "Report a vulnerability". Include what you found, how to reproduce it and the affected version. You will get a reply as soon as the maintainer can; this is a personal project with no service-level promises.

Supported version: the latest release.

## Threat model in short

Cookie Sync assumes you run the server yourself and that the server, and the network between it and your browsers, may be observed or tampered with.

Protected:

- Cookie names, domains, paths and values are encrypted in the browser (AES-256-GCM) with a key derived from the sync code. The server never gets the key.
- The server only sees opaque record ids (HMAC), timestamps, ciphertext sizes, and the SHA-256 hash of an auth token.

Not protected:

- Anyone with the sync code can read all synced cookies and use the sessions. It is a master password.
- The code and the cookies sit unencrypted in each browser profile's extension storage. Malware or anyone with access to your profile can read them.
- Over plain HTTP, an eavesdropper sees metadata and the bearer token. With the token they can read ciphertext and overwrite records (denial of service, not decryption). Use a private network or TLS.
- A malicious server can withhold, delete or roll back records and see access patterns.
- Sites may detect the same session in several places and react.

In scope for reports: weaknesses in the crypto construction, ways for the server or a network attacker to read or forge cookies, bugs that make the extension send excluded data, cross-site or extension-message abuse, server input handling (crashes, resource exhaustion beyond documented limits), and the server's Docker image and release binaries.

The server's limits: request bodies up to 16 MiB (4 KiB for a sync code it does not know yet), 2,000 records per request, records up to 20,000 characters, 64 waiting requests per space (more are answered at once), and `MAX_ROWS` records (default 50,000) and `MAX_SPACES` spaces (default 1). It sends no CORS headers, so web pages cannot call it.

Out of scope: attacks that need the sync code or local access to the browser profile; the limits listed above; the behaviour of third-party websites.
