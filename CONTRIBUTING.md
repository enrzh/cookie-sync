# Contributing

Small project, small rules.

- Open an issue before a large change. Bug fixes and docs fixes can go straight to a pull request.
- Keep it simple: the extension has no runtime dependencies and no build step for Chrome (the Firefox build only rewrites `manifest.json`), and the server is one file. Please keep it that way. Changes to the extension must work in both Chrome and Firefox.
- Anything that touches the crypto, the record format or the deletion guards needs a test and a note in the pull request on why it is safe.
- Run `bun run test` before you open a pull request. `bun run test:unit` is fast. `bun run test:e2e` starts real browser profiles and needs Chrome for Testing or Chromium, and Firefox for the Firefox part (see the README).
- Never put a real sync code, server address, cookie or personal detail into an issue, a test or a commit.
- Security problems: do not open a public issue, see [SECURITY.md](SECURITY.md).

By contributing you agree that your work is released under the MIT license.
