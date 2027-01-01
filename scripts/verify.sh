#!/usr/bin/env bash
# Everything that must pass before a change counts as done; exit 0 only if all of it did.
# Needs Bun and a Rust toolchain. Real-browser tests are separate: bun run test:e2e
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
step() { printf '\n== %s\n' "$*"; "$@"; }

step bun install --frozen-lockfile
step bun run check            # types of the extension's JavaScript
step bun run test:unit        # builds the Rust server, then runs it; also checks the Chrome manifest
step bun run build:firefox    # Chrome runs extension/ as it is: nothing to build
step cargo fmt --check --manifest-path server/Cargo.toml
step cargo clippy --all-targets --locked --manifest-path server/Cargo.toml -- -D warnings
step cargo test --locked --manifest-path server/Cargo.toml
printf '\nverify: all passed\n'
