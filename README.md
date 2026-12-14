# Swift Sim

**Build, hot reload, and test real iPhone apps from a Mac-hosted coding agent.**

Swift Sim connects your existing coding agent — **Codex**, **Cursor**, **Claude Code**, or **OpenCode** — to your iPhone. Code stays on your Mac, Xcode compiles and signs locally, and every completed change is routed to your phone automatically:

- **Live hot reload** for compatible Swift and SwiftUI edits in Debug builds (over your private Tailnet — no reinstall, state preserved where supported).
- **Signed iPhone builds** when a change touches stored properties, signatures, resources, packages, or capabilities — installed automatically via Xcode when reachable, queued as an in-app prompt, or delivered over a temporary HTTPS link. App identity and saved user data stay intact.
- **On-demand Debug inspection & optional UI testing** — pull screenshots, element trees, or saved developer-menu reports directly from the running Debug app, or approve a time-limited full-UI test session.
- **Optional live Simulator previews** — stream and control a Mac-hosted iOS Simulator from your iPhone when you ask for a preview.

> **Public beta notice:** Swift Sim is under active development and ships via Homebrew (`brew trust` is required for this tap). See [TestFlight](docs/TESTFLIGHT.md) for current Companion beta status and [Security](docs/SECURITY.md) for the trust model.

---

## Quick start

### 1. Install on your Mac

Requires an Apple silicon Mac with Xcode, Node.js 24, and Homebrew.

```sh
brew trust --formula miguelosaurus/tap/swift-sim
brew install miguelosaurus/tap/swift-sim
swift-sim setup
```

`swift-sim setup` starts the local helper (`127.0.0.1:47217`), installs the pinned live engine, and configures every detected coding agent automatically. Check readiness anytime with `swift-sim doctor`.

### 2. Install and pair the iPhone Companion

Install **Swift Sim Companion** from [TestFlight](https://testflight.apple.com/join/HMUUFYNK) (see [TestFlight status](docs/TESTFLIGHT.md), or build from `Companion/SwiftSimCompanion.xcodeproj` in Xcode), connect Mac and iPhone to your private Tailnet, then pair:

```sh
swift-sim pair --qr
```

In the Companion app, open **Mac connection → Scan code**. A green status dot confirms pairing.

### 3. Build and iterate from your agent

Tell your coding agent once:

> *"Test this app on my iPhone with Swift Sim."*

From then on, the agent automatically delivers each completed change in that thread:

- Compatible Swift edits update live on your running Debug app (or queue cleanly while your phone is locked, offline, or in another app, then apply when you return).
- Structural changes compile a fresh signed build and deliver it automatically via Xcode, a foreground install prompt, or an install link — without wiping your app's data.

To enable hot reload in an app for the first time, add the `SwiftSimLive` SwiftPM package (Debug-only) and attach `.swiftSimLive()` to your root view. See [Setup](docs/SETUP.md) for the step-by-step walkthrough.

---

## How it works

```text
Coding Agent (Codex / Cursor / Claude Code / OpenCode)
   │  runs `swift-sim deliver-change` after each completed edit
   ▼
Mac Helper (`127.0.0.1:47217`, local SQLite state)
   ├── Compatible Swift edit ──► Private Tailnet (Debug-only) ──► Running iPhone App (live update)
   ├── Structural change ──────► Native Xcode / Foreground Prompt / Temporary HTTPS Install Link
   └── Explicit preview ───────► Private Tailnet ───────────────► Swift Sim Companion (Simulator stream)
```

- **Local-first & private:** Your coding agent stays the only agent. Source code, compilation, and signing keys stay on your Mac; only signed `.ipa` artifacts and compiled Debug patches travel to your iPhone.
- **Strict lane boundaries:** Hot reload runs only in development-signed Debug builds over your private Tailnet — never in Release, TestFlight, or App Store builds. Signed `.ipa` install links work without Tailscale through an isolated single-build HTTPS gateway.
- **Honest status:** Swift Sim distinguishes **Queued**, **Install opened**, and verified **Installed** — it never fakes completion from a tap or notification.

---

## Updating

Swift Sim has no background auto-updater.

```sh
swift-sim update
```

Reload or start a new agent session when packaged skill instructions or the runtime protocol change.

---

## Documentation

Browse the full [Documentation Guide](docs/README.md), or jump directly to:

- **Getting started:** [Setup](docs/SETUP.md) · [Agent Workflows](docs/AGENT_WORKFLOWS.md) · [TestFlight](docs/TESTFLIGHT.md)
- **Delivery & hot reload:** [Async Hot Reload](docs/ASYNC_HOT_RELOAD.md) · [Foreground Installs](docs/FOREGROUND_INSTALLS.md) · [Managed Delivery](docs/MANAGED_DELIVERY.md) · [Xcode Build History](docs/XCODE_BUILD_IMPORT.md)
- **Phone tools & testing:** [App Library](docs/APP_LIBRARY.md) · [Developer Menu & App Context](docs/DEVELOPER_MENU.md) · [App Testing](docs/APP_CONTROL.md) · [Notifications](docs/NOTIFICATIONS.md)
- **System & help:** [Architecture](docs/ARCHITECTURE.md) · [Security](docs/SECURITY.md) · [Privacy](docs/PRIVACY.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Getting Help](docs/GETTING_HELP.md)
- **Contributing:** [Contributing](CONTRIBUTING.md) · [Development](docs/DEVELOPMENT.md) · [Releasing](docs/RELEASING.md) · [Changelog](CHANGELOG.md)

## License

Apache License 2.0 — see [LICENSE](LICENSE) and [THIRD_PARTY.md](THIRD_PARTY.md).
