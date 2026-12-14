# Setup, updates, and optional push

Read for first-time Mac setup, version/protocol drift, managed delivery enrollment, or optional APNs push configuration. Never run `doctor` or `setup` before ordinary warm edits.

## Install and verify Mac setup

```sh
command -v swift-sim
swift-sim setup
swift-sim doctor --json
```

- `swift-sim setup` starts/refreshes the localhost helper (`127.0.0.1:47217`), verifies the pinned live engine archive, and installs bundled integrations for Codex, Cursor, Claude Code, and OpenCode.
- `doctor --json` separates three lanes:
  - `deviceInstalls` — signed iPhone builds (no Tailscale needed)
  - `remoteHotReload` — Debug-only live patches over private Tailnet
  - `simulatorPreview` — optional Mac Simulator streaming over private Tailnet
- Fix only items marked `needs-attention`. Remember: `doctor` readiness checks local prerequisites only — it does not prove cold-launch or live hot reload on the phone (complete [live project integration](live-project-integration.md) for that).

## Managed Cloudflare delivery enrollment (optional)

If the operator supplied an enrollment file (`0600`), import it once during setup:

```sh
swift-sim setup --delivery-enrollment-file "/path/to/enrollment.json"
```

If an invitation expires (24 hours) before enrollment finishes, re-run setup with a fresh invitation from the same broker.

## Pairing prerequisite

Before pairing an iPhone, run `swift-sim setup-status` and require `ok: true`, then follow [pairing](pairing.md).

## Updates and version drift

There is no background updater.

- **Installed release (Homebrew):** run `swift-sim update`.
- **Source checkout:** run `swift-sim setup`.
- **When to reload the agent:** Reload the integration (Cursor reload window, Claude Code `/reload-plugins`) or start a new agent session **only** when packaged instructions or the version contract changed. A same-version helper restart or read-only diagnosis does not require a new session.
- **Typed readiness errors:** Timeout, connection refusal, HTTP failure, invalid health JSON, and version/protocol mismatch each map to different recovery actions — a failed health probe never proves project setup is missing.
- **Local engine candidates:** Keep explicitly staged local engine candidates explicit; never silently replace them with an older public engine.

## Optional Apple Push Notifications (APNs)

The Companion activity inbox works without push credentials. Background iOS alerts require an **APNs signing key** (`.p8`, `chmod 600` — not an App Store Connect API key) for the Apple team that owns the installed Companion bundle ID:

```sh
swift-sim notifications configure \
  --key-file "/private/path/AuthKey.p8" \
  --key-id "<APNs-key-id>" \
  --team-id "<team-id>" \
  --topic "<companion-bundle-id>"

swift-sim notifications status   # inspect configuration without printing secrets
swift-sim notifications disable  # stop new sends
```

- Public-beta testers using the distributed Companion cannot configure APNs with an unrelated personal Apple team key; do not ask them for keys or imply that enabling iOS notification permission alone turns on background alerts.
- APNs acceptance means Apple queued the alert, never that iOS displayed it.
