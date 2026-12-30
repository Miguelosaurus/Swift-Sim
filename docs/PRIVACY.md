# Swift Sim Privacy Policy

Effective November 8, 2026

Swift Sim is a companion for installing development builds produced on a Mac you own and optionally streaming an iOS Simulator. Managed install delivery uses the enrollment broker described below. SEA & SEA LLC does not operate a Swift Sim user-account, artifact-storage, analytics, or advertising service and does not collect personal data through the Swift Sim iPhone app.

## Data the App Handles

Swift Sim handles the following data solely to provide its core functionality:

- The private Mac helper address you configure
- Opaque durable Mac pairing credentials (stored in the iOS Keychain)
- Recent Simulator session names, connection metadata, and opaque Simulator-session tokens (stored locally on the iPhone in app `UserDefaults`)
- App-grouped build history, archive state, and install-request/verification status
- Simulator video frames, controls, and logs exchanged directly with your Mac
- Opaque device-build tokens
- An optional pairing-scoped iPhone selector for installed-version checks (the Xcode device identifier stays on your Mac)
- Friendly device name and installed version/build when connected-device verification runs
- Your preferred App Testing duration and local notification settings

Source code, Git history, Xcode projects, signing certificates, provisioning profiles, local SQLite state (`~/.swift-sim/state.sqlite`), build logs, and staged `.ipa` files stay on your Mac. Simulator frames and logs are displayed in the app and are never uploaded to SEA & SEA LLC.

During QR pairing, your Mac prints a single-use invitation (default 5-minute TTL) that your iPhone exchanges directly with your Mac helper over your private Tailnet for a durable pairing credential. The invitation is not a Swift Sim cloud account or Cloudflare link.

When optional Debug hot reload is enabled, source code stays on your Mac; the running Debug app receives compiled code patches directly over your private Tailnet. On-demand Debug screenshots, element snapshots (with text-entry values omitted), and developer-menu reports are pulled only when explicitly requested and are never uploaded automatically.

Optional App Testing uses a separately installed testing runner and a time-limited session approved on your iPhone. During an approved session, your coding agent can inspect the screen and perform supported UI actions. This lane is separate from ordinary builds, hot reload, and notifications. Releasing the test session can leave the runner open until its iPhone time limit or until you stop it. A subsequent test requires its own approval. Companion can reuse successful authentication in memory for up to 90 seconds when you retry the same request on the same pairing for the same app and duration. It does not store your biometric data or passcode.

## Network and Third-Party Services

| Feature | Transport | Data sent |
| --- | --- | --- |
| **Hot reload, App Library, Debug inspection, App Testing, Simulator preview** | Your private Tailscale network (Tailnet) | Compiled Debug patches, library/activity status, requested screenshots/element snapshots, testing commands, and Simulator video frames — directly between your Mac and iPhone. Tailscale processes traffic under its own policies. |
| **Signed `.ipa` install links (when used)** | Temporary HTTPS via Cloudflare Quick Tunnel (unenrolled) or an enrolled managed Cloudflare Named Tunnel | Token-scoped routes for that single unexpired build: install page, signed `.ipa`, OTA manifest, app icon, scoped status, sanitized logs, links, and install-request/verification endpoints. No source code, pairing tokens, or local paths are exposed. Cloudflare processes tunnel traffic under its own policies. |
| **Managed delivery enrollment (optional)** | Managed delivery broker | Opaque installation identity, credential hashes, tunnel allocation, and recent-use timestamps for allocation maintenance. No `.ipa` files or source code are stored by SEA & SEA LLC. |
| **Coding agent host** | Your local Mac | Codex, Cursor, Claude Code, or OpenCode orchestrate Swift Sim locally; any code or requested Debug context your chosen agent processes is governed by that provider's own policies. |

## Optional Apple Notifications

The in-app Activity inbox works without Apple push credentials. When a matching push sender is configured, your iPhone registers its APNs device token and notification preferences with your paired Mac. Your Mac stores that registration privately and sends bounded alert titles/bodies and opaque event/build/request IDs to Apple's APNs service — never source code, signing keys, pairing credentials, or bearer install links.

The public beta does not include a shared Swift Sim push relay; optional local push uses an owner-private signing key kept on your Mac. Apple processes notification traffic under its own policies. You can disable notifications or unpair your Mac anytime; APNs acceptance is never proof of display or installation.

## Retention and Deletion

- **On your iPhone:** Unpairing your Mac in **Mac connection** clears the Keychain pairing credential, paired Mac connection state, and Mac-synced app entries from your iPhone. Local-only app history and up to eight recent Simulator sessions may remain on your device until you clear that history or delete the Companion app. Archiving hides an app without deleting its history.
- **On your Mac:** Stop the helper and remove `~/.swift-sim/` to delete saved pairings, SQLite state, logs, and staged builds. Bounded retention cleans expired delivery artifacts and obsolete compiler caches without touching project source.
- Because SEA & SEA LLC does not collect or retain Swift Sim user data on its servers, there is no developer-held account data to request or delete.

## Tracking and Advertising

Swift Sim does not track users, display ads, or share activity with data brokers or ad networks.

## Changes and Contact

Material updates to this policy are published in this repository with a revised effective date. Privacy questions can be sent to `serram1994@gmail.com`.

For security boundaries and token revocation, see [Security](SECURITY.md).
