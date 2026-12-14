# Security

Swift Sim is built around a local-first trust model: source code, compilation, signing keys, and state stay on your Mac, and private capabilities never cross public tunnels.

For vulnerability reporting, see [SECURITY.md](../SECURITY.md).

## Trust boundaries

| Surface | Network exposure | Auth & lifetime | What it can access |
| --- | --- | --- | --- |
| **Mac Helper** (`127.0.0.1:47217`) | Localhost + private Tailscale Serve only | Durable pairing bearer token (stored in iOS Keychain) | App library, activity inbox, build triggers, pairing status, Simulator streams, App Testing approvals |
| **Live Engine** (`:8887`) | Localhost + private Tailnet only — **never** public | Scoped to a single Debug binary & development team | Debug-only live code patches, Debug inspection/tools, foreground install handoffs |
| **Device-Build Gateway** (`127.0.0.1:47219` managed; dynamic loopback port for Quick Tunnel) | Temporary HTTPS (Cloudflare Quick Tunnel or enrolled managed tunnel) | Per-build random bearer token, default 2-hour TTL | Token-scoped routes for that single build only: install page, `.ipa`, OTA manifest, app icon, scoped status, sanitized logs, links, and install-request/verification endpoints |
| **QR Pairing Invitation** | Exchanged over private Tailnet | Single-use, 5-minute default TTL (`--ttl-minutes 1..15`) | Bootstraps a durable pairing credential without embedding the durable token in the QR code |

## Release and App Store exclusion

- `SwiftSimLive` compiles out of Release, TestFlight, and App Store builds.
- Live patch loading, the Debug developer menu, and `-interposable` linker scoping are strictly Debug-only.
- The iPhone Companion never executes your project's code.

## Credential & local data protection

- **Local SQLite store:** Pairings, build metadata, activity events, and delivery state live in `~/.swift-sim/state.sqlite` on your Mac with owner-only file permissions.
- **iOS Keychain:** The Companion stores its durable Mac pairing token in the iOS Keychain (never in `UserDefaults` or iCloud backup).
- **Redacted diagnostics:** Companion's **Details → Copy details** report and CLI user-facing replies strip bearer tokens, private URLs, local home paths, device/Simulator UDIDs, Apple team IDs, signing keys, and raw logs before output.
- **Bearer secret hygiene:** Pairing links, QR codes, Simulator session links, and temporary install links grant direct access until they expire or are revoked. Never paste them into public issues, PRs, screenshots, or logs.

## Network rules

- Keep port `8887` off Tailscale Funnel, Cloudflare tunnels, public DNS, and router port-forwarding.
- Do not point Tailscale Funnel at the Mac helper (`47217`).
- Signed `.ipa` install links work without Tailscale specifically because the build gateway is isolated from every private helper route (public requests to `/api/pairing/*` or `/api/sessions/*` return `404`).

## App Testing isolation

- Full UI control (`app-control`) is strictly opt-in and off during normal coding, hot reload, and installs.
- **Notification-approved sessions** (bounded Swift Sim runner `1.98.16-swiftsim.2+`) require explicit on-phone confirmation (Face ID, Touch ID, passcode, or iOS UI Automation authorization) and enforce a user-chosen hard time limit (5–60 minutes); `1.98.16-swiftsim.3+` also auto-stops after 5 minutes of inactivity.
- **Separately agreed manual sessions** (stock `iCTRL 1.98.16` or manual bounded-runner startup) require the user to launch the paired runner on the iPhone first and allow `app-control open` without a notification approval request.
- Agents never use App Testing to tap iOS installation prompts or system permission alerts.
