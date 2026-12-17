# Setup

Get Swift Sim running on your Mac, pair your iPhone, and prepare an iOS project for live updates.

## Requirements

- **Mac:** Apple silicon, macOS with Xcode and Xcode Command Line Tools, Homebrew, and Node.js 24.
- **iPhone:** Running iOS with Developer Mode enabled and registered to your Apple development team.
- **Network:**
  - **Signed device builds (install links):** no Tailscale required.
  - **Hot reload, paired library, Debug inspection, and Simulator previews:** Mac and iPhone signed into the same private Tailscale network (Tailnet).

## 1. Install the Mac CLI and helper

```sh
brew trust --formula miguelosaurus/tap/swift-sim
brew install miguelosaurus/tap/swift-sim
swift-sim setup
```

`swift-sim setup` performs four actions:
1. Starts or refreshes the localhost Mac helper (`127.0.0.1:47217`) and initializes local SQLite state (`~/.swift-sim/state.sqlite`).
2. Installs and verifies the pinned live compilation engine (`0.5.15`).
3. Installs the shared agent skill and plugin manifests for every detected host (**Codex**, **Cursor**, **Claude Code**, **OpenCode**).
4. Configures private Tailscale Serve routing when Tailscale is available.

Verify your setup anytime:

```sh
swift-sim doctor
```

`doctor` reports three independent lanes: **Device installs**, **Remote hot reload**, and **Simulator preview**. You only need to fix items marked for attention in the lanes you plan to use.

### Optional: Managed Cloudflare delivery enrollment

If you received an operator enrollment file for stable managed install links (see [Managed Delivery](MANAGED_DELIVERY.md)), import it once during setup:

```sh
chmod 600 /path/to/enrollment.json
swift-sim setup --delivery-enrollment-file /path/to/enrollment.json
```

## 2. Install and pair the iPhone Companion

1. Install **Swift Sim Companion** via [TestFlight](TESTFLIGHT.md) (or run `Companion/SwiftSimCompanion.xcodeproj` from Xcode onto your iPhone).
2. Confirm your Mac and iPhone are connected to the same private Tailnet.
3. On your Mac, verify the private route and generate a pairing QR code:
   ```sh
   swift-sim setup-status
   swift-sim pair --qr
   ```
4. On your iPhone, open **Swift Sim → Mac connection → Scan code** and scan the terminal QR code (or run `swift-sim pair` and open/paste the pairing link).

Pairing is confirmed when the status indicator turns **green**.

| Indicator | Meaning |
| --- | --- |
| Gray | No Mac paired |
| Yellow | Checking Mac connection |
| Green | Paired Mac reachable |
| Red | Paired Mac unreachable or credential rejected |

QR invitations are single-use and expire after 5 minutes by default (`--ttl-minutes 1..15`). Treat pairing links and QR codes like passwords.

## 3. Enable live hot reload in your iOS project

Signed device builds work with any Xcode iOS project without code changes. To enable live hot reload, foreground install prompts, and the Debug developer menu:

1. **Add the SwiftPM package** to your app target, pinned to the exact release tag:
   - Repository URL: `https://github.com/Miguelosaurus/Swift-Sim`
   - Product: `SwiftSimLive`
2. **Attach `.swiftSimLive()` once** on your root SwiftUI view (wrap in `#if DEBUG` if preferred; `SwiftSimLive` itself is a no-op outside Debug):
   ```swift
   import SwiftUI
   #if DEBUG
   import SwiftSimLive
   #endif

   @main
   struct MyApp: App {
       var body: some Scene {
           WindowGroup {
               ContentView()
               #if DEBUG
                   .swiftSimLive()
               #endif
           }
       }
   }
   ```
3. **Install one initial Debug build** through your coding agent (or `swift-sim build-device --project ... --scheme ... --configuration Debug --allow-provisioning-updates`), keeping your existing bundle ID, team, and entitlements so app data stays intact.
4. **Launch the app once on your iPhone** while Tailscale is connected. If macOS shows a matching prompt for your development signing key, choose **Always Allow**.

For first-time setup from your coding agent, simply ask: *"Set up Swift Sim for this project and verify hot reload on my iPhone."*

## Updating Swift Sim

Swift Sim does not auto-update in the background. To upgrade an installed Homebrew release:

```sh
swift-sim update
```

This upgrades the formula, refreshes the helper and pinned live engine, and updates your coding agent integrations. If packaged instructions or the protocol version changed, reload your editor/plugin (Cursor reload window, Claude Code `/reload-plugins`) or start a new agent session.

The 0.6.27 Mac update keeps the existing Companion connection protocol. See [TestFlight availability](TESTFLIGHT.md#availability) for the published iPhone build.

## Uninstalling

```sh
swift-sim device-delivery-stop || true
brew services stop swift-sim || true
brew uninstall swift-sim
```

Local state lives under `~/.swift-sim/` and can be removed once you no longer need saved builds or pairing history.
