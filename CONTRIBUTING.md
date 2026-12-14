# Contributing to Swift Sim

Thanks for helping improve Swift Sim. The repository spans a Node.js 24 Mac CLI/helper, a native SwiftUI iPhone Companion, a Debug SwiftPM SDK, shared coding-agent instructions, and release packaging. Changes should keep those components version-aligned and preserve the local-first security model.

## Before you start

- Search existing issues before opening a new one.
- Open a feature request before changing the trust model, supported agent hosts, or delivery architecture.
- Report security issues privately via [SECURITY.md](SECURITY.md), never in a public issue.
- Keep changes focused. Preserve hot-reload latency, honest verification states, app identity, and saved user data.
- Read [AGENTS.md](AGENTS.md) when working with a coding agent (the architecture-consolidation protocol applies only to that program, not ordinary fixes).

## Repository map

| Area | Location |
| --- | --- |
| CLI & Mac helper | `mac-helper/src/`, `mac-helper/bin/`, tests in `test/` |
| iPhone Companion | `Companion/SwiftSimCompanion/`, tests in `Companion/SwiftSimCompanionTests/` |
| Debug SDK (`SwiftSimLive`) | `Sources/SwiftSimLive/`, tests in `Tests/SwiftSimLiveTests/` |
| Shared agent skill & manifests | `plugins/swift-sim-companion/` |
| Packaging & release scripts | `scripts/release/`, `packaging/`, `mac-helper/compatibility.json` |
| Public docs & historical records | `docs/` (`docs/evidence/` and `docs/internal/` are dated records) |

Edit source files — never generated `dist/`. Keep one shared skill in `plugins/swift-sim-companion/skills/remote-simulator-companion/` rather than duplicating per-host copies, and never change an engine pin without updating `mac-helper/compatibility.json`.

## Local verification

Requires an Apple silicon Mac, Xcode, Node.js 24.x, and Homebrew.

```sh
npm ci
npm run check
SWIFT_SIM_DISABLE_CLIENT_AUTOCONNECT=1 swift test
```

Node tests run against isolated fixtures and do not touch your live `~/.swift-sim/` state. For source-checkout CLI checks after building, run `node dist/mac-helper/bin/swift-sim-entry.js`. (Only use `npm link` if you intentionally want to replace your global `swift-sim` binary.)

To run iPhone Companion tests on a task-owned Simulator (pick a UDID from `xcrun simctl list devices available`):

```sh
SWIFT_SIM_MANAGED_BUILD=1 xcodebuild test \
  -project Companion/SwiftSimCompanion.xcodeproj \
  -scheme SwiftSimCompanion \
  -destination "platform=iOS Simulator,id=$SIMULATOR_UDID" \
  -configuration Debug \
  -parallel-testing-enabled NO \
  -derivedDataPath .build/contributor-companion \
  CODE_SIGN_IDENTITY=-
```

`SWIFT_SIM_MANAGED_BUILD=1` prevents the Xcode import hook from writing to your running helper. Physical-device testing requires explicit device-owner availability and a restore plan; never uninstall an owner's app.

See [Development](docs/DEVELOPMENT.md) for device builds, benchmarks, and manual end-to-end checks.

## Security checks

Scan staged changes and dependencies before opening a PR:

```sh
brew install gitleaks
bash scripts/check-secrets.sh --staged
npm audit --audit-level=moderate
```

Run `bash scripts/check-secrets.sh --history` to scan reachable Git history (override binary with `GITLEAKS_BIN`). Never commit real device UDIDs, Apple Team IDs, signing identities, private hostnames, install links, tokens, or absolute home paths.

## Pull requests

Include in every PR:
- The problem solved and user-visible result
- Light/dark and large-text screenshots (or short recording) for UI changes
- Tests added or updated and exact verification commands run
- What was *not* verified (mocks, Simulator builds, and native receipts are distinct levels of proof)
- Any security, privacy, signing, or compatibility impact

Keep build artifacts under ignored `.build/` directories and stop any task-owned servers or Simulators when finished.

## Core project rules

- The user's coding agent stays the only agent — Swift Sim never spawns another one.
- Compilation and signing stay on the Mac.
- Signed install-link fallback works without Tailscale; private features use the paired Tailnet.
- Matching app updates preserve bundle ID, signing team, entitlements, and user data.
- CLI, helper, skill, manifests, and docs describe the same behavior in direct, calm language free of internal trivia.

By contributing, you agree your contribution is licensed under [Apache License 2.0](LICENSE). See [Releasing](docs/RELEASING.md), [THIRD_PARTY.md](THIRD_PARTY.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
