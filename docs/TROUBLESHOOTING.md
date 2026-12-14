# Troubleshooting

Find your symptom below to diagnose and recover without unnecessary rebuilds or restarts.

---

## Setup & Connection

### CLI, helper, or coding-agent skill isn't working
Install or refresh from Homebrew and run setup:

```sh
brew trust --formula miguelosaurus/tap/swift-sim
brew install miguelosaurus/tap/swift-sim
swift-sim setup
swift-sim doctor
```

If packaged skill instructions or the protocol version changed, reload your editor/plugin (Cursor reload window, Claude Code `/reload-plugins`) or start a new agent session.

### Mac helper isn't responding
Check whether the localhost helper (`http://127.0.0.1:47217/health`) is running:

```sh
swift-sim doctor
brew services list
```

If a delivery failed before admission because the helper or live engine was stopped, run `swift-sim recover-delivery --request <request-id>` (or `swift-sim recover-delivery --project "<App.xcodeproj>" --scheme "<scheme>"` / `--workspace`; bare `recover-delivery` returns `RECOVERY_SCOPE_REQUIRED`), or run `swift-sim setup` to refresh the service. A timeout or refused connection does not mean your project setup is missing.

### Pairing fails or Mac status dot is red
1. Run `swift-sim setup-status` on your Mac and confirm `ok: true` with your private Tailscale Serve URL.
2. Confirm both Mac and iPhone are connected to the same private Tailnet.
3. Generate a fresh invitation (`swift-sim pair --qr` or `swift-sim pair`). QR invitations are single-use and expire after 5 minutes.
4. Scan from **Mac connection → Scan code**, or use **Open or Paste Pairing Link** if camera access is unavailable.

---

## Hot Reload & Live Delivery

### Live edit didn't appear on iPhone
Check the request before retrying or rebuilding:

```sh
swift-sim live-delivery-status --request <request-id>
```

- **Phone locked, backgrounded, offline, or app closed:** Normal — the edit is queued and applies automatically the next time you open your Debug app (any screen).
- **Tailscale off on iPhone (`LIVE_PHONE_TAILSCALE_OFFLINE`):** Turn on Tailscale on your iPhone and return to the Debug app.
- **Need to cancel a waiting edit:** Run `swift-sim live-delivery-cancel --request <request-id>` before it applies.

### Hot reload reports not ready
Run `swift-sim live-status --project "<App.xcodeproj>/project.pbxproj"` and check:
1. `SwiftSimLive` is linked to the Debug target and `.swiftSimLive()` is attached once on your root view.
2. You installed an initial Debug build through Swift Sim and launched it once over your private Tailnet.
3. Both Mac and iPhone share the same private Tailnet and your app uses the same signing team.

### Engine, SDK, or helper update required
This is a version/protocol mismatch, not temporary phone absence. Run `swift-sim update` (or `swift-sim setup` from a source checkout), then install one fresh Debug build if an SDK update is required.

### Delivery is stuck or uncertain
Run recovery once without resubmitting your source edit:

```sh
swift-sim recover-delivery --request <request-id>
```

Swift Sim checks native receipts and fences uncertain attempts safely rather than replaying a partial load.

---

## Signed Builds & Installs

### Signing or provisioning fails during a build
Inspect the Xcode signing error in the build output:
- Confirm your Apple Development Team, bundle ID, registered iPhone UDID, capabilities, and provisioning profile.
- Approve only a matching macOS keychain prompt for your development key with **Always Allow**.
- Keep bundle ID, team, and compatible entitlements unchanged so iOS updates in place without wiping app data.

### Live-enabled Debug build has a linker compatibility failure
Some Apple linkers emit unresolved private self-imports when global `-interposable` is combined with static archives or native libraries (for example, Rust static libraries).

During managed Debug builds, Swift Sim automatically scopes `-interposable` to your app target's own `LinkFileList` objects and verifies the linked binary before packaging. If scoped linking still cannot produce a valid live-enabled binary, Swift Sim falls back to a normal signed Debug build (`archiveFallback: true`, with hot reload disabled for that build) instead of failing or shipping a broken binary.

- Do not add a global classic-linker override or apply interposition flags to Release builds.
- Check your target's Debug `OTHER_LDFLAGS` for conflicting custom interposition flags.

### Install link failed or managed tunnel is temporarily unavailable
- If a managed Cloudflare tunnel is briefly unreachable, your `.ipa` is already saved (`install-link-pending`) — Swift Sim retries the connection automatically. You do not need to rebuild.
- For a stale Quick Tunnel, check `swift-sim device-delivery-status` and run `swift-sim device-delivery-stop`.
- Device install links work without Tailscale.

### Multiple iPhones reachable / wrong iPhone checked for install status
Pass `--device <id>` on `deliver-change` or `deliver-build` to choose a specific iPhone, or link the iPhone Companion should check for installed versions:

```sh
swift-sim link-inventory-device --device <device-id>
```

Open and confirm the printed pairing-scoped link in **Swift Sim Companion** on the intended iPhone to complete binding.

### Not enough free disk space for builds
Reclaim obsolete compiler and build caches without deleting your source code or app data:

```sh
swift-sim prune-build-caches          # preview what can be freed
swift-sim prune-build-caches --apply  # reclaim space
```

---

## App Testing & Simulator Previews

### App Testing stopped or won't connect after an iPhone reboot
After an iPhone restarts, iOS requires an Apple developer connection (USB or trusted Xcode Wi-Fi) once to remount its developer image. Reconnect to your Mac's Wi-Fi or USB, then ask your agent to reconnect testing. If the testing app is running but unreachable, check its notification for **Enable Remote Access**.

### Simulator preview is blank, frozen, or lagging
1. Check `swift-sim setup-status` and confirm the private Tailscale Serve route is healthy.
2. Wait a few seconds for the native H.264 decoder to request a keyframe before starting a new session.
3. Never run an unscoped `serve-sim --kill` (it can terminate another task's session).

---

## Sharing diagnostics with your agent

If an error appears on your iPhone, tap **Details → Copy details** and paste it into your coding agent. The report includes the exact build or request ID and automatically redacts tokens, private URLs, signing keys, and local paths.
