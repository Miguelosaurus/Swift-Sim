# Architecture

Swift Sim keeps code, compilation, signing, and state on your Mac while giving your iPhone fast, private access to running apps, signed builds, and optional Simulator previews.

## Components

| Component | Location | Role |
| --- | --- | --- |
| **CLI & Mac Helper** | `mac-helper/` | Node.js 24 CLI (`swift-sim`) and localhost HTTP helper (`127.0.0.1:47217`) that coordinates builds, live reload, pairing, notifications, and Simulator sessions. |
| **Local State Store** | `~/.swift-sim/state.sqlite` | Authoritative SQLite store for pairings, device builds, delivery queues, desired-source state, and activity events. (Optional App Testing leases are stored separately in the `app-control` runner's private session file.) |
| **Live Compilation Engine** | Pinned InjectionNext fork (`0.5.15`) | Compiles compatible Swift edits against a Debug build's captured compiler map and delivers patches over port `8887` on the private Tailnet. |
| **Debug SDK (`SwiftSimLive`)** | `Sources/SwiftSimLive/` | Debug-only SwiftPM library embedded in your iOS app for live code replacement, state-preserving refresh, foreground install handoff, developer menu, and on-demand inspection/input. |
| **iPhone Companion** | `Companion/SwiftSimCompanion/` | Native SwiftUI iPhone app for pairing, browsing your App Library, starting **New build**, viewing Activity, approving **Test with agent**, and viewing optional Simulator streams. |
| **Shared Agent Skill** | `plugins/swift-sim-companion/` | Single skill and manifest bundle installed into Codex, Cursor, Claude Code, and OpenCode. |

## Delivery lanes

```text
                       ┌────────────────────────────────────────────────────────────┐
                       │                         Your Mac                           │
Coding Agent ──CLI───► │  Mac Helper (127.0.0.1:47217, state.sqlite)                │
                       │    ├── Live Engine (:8887, private Tailnet)                │
                       │    ├── Native Xcode Installer (USB / Wi-Fi)                │
                       │    ├── Isolated Build Gateway (127.0.0.1:47219 managed /   │
                       │    │     dynamic loopback port for Quick Tunnel)           │
                       │    └── Optional Simulator Stream (Tailnet)                 │
                       └────────────────────────────────────────────────────────────┘
                                  │                        │
                      Private Tailnet only       Isolated HTTPS tunnel
                 (Hot reload, Companion, Testing,  (Token-scoped build gateway:
                   Debug inspection, Simulator)     page, .ipa, manifest, icon,
                                                    status, logs, verify — no
                                                    Tailscale)
                                  │                        │
                                  ▼                        ▼
                                           Your iPhone
```

### 1. Live hot reload (Debug-only, private Tailnet)
1. `swift-sim deliver-change` compares your changed Swift files against the installed Debug baseline using the live classifier.
2. Compatible edits (including function/view bodies, new private/internal helpers, new `.swift` files, new stateful SwiftUI views, and up to 32 added `@State` fields per eligible view) compile into a dynamic patch and queue durably on the Mac.
3. The running Debug app receives the patch over your private Tailnet, replaces symbols, refreshes the screen (preserving view state where supported), and returns a verified native receipt (`applied`, `refreshed`, advancing `revision`).
4. Confirmed edits are stored as desired source for that exact Debug binary so relaunches reconnect and restore automatically.

### 2. Signed device builds
When a change crosses a binary or resource boundary (existing stored properties, public signatures, assets, packages, `Info.plist`, capabilities, or signing), Swift Sim compiles and signs an `.ipa` locally on your Mac (preserving bundle ID, signing team, entitlements, and app data) and routes it automatically:
1. **Native Xcode install** when one unique developer-paired iPhone is reachable over Wi-Fi or USB.
2. **Foreground install prompt** for integrated Debug apps (using the paired Mac's private Tailscale HTTPS origin when available).
3. **Temporary HTTPS install link** through the isolated single-build gateway (`127.0.0.1:47219` for enrolled managed Cloudflare tunnels; dynamically allocated loopback ports for account-free Cloudflare Quick Tunnels).

### 3. Optional Simulator preview
Only started when explicitly requested (`swift-sim start-session`). Streams a single UDID-bound Mac Simulator to Swift Sim Companion over private Tailscale Serve (`native-companion` H.264 stream preferred; `serve-sim` fallback). The Companion never executes your project code.

## Key invariants

- **One coding agent:** Swift Sim never spawns a second LLM or background agent.
- **Honest verification:** Every lane separates *queued*, *opened/requested*, and *verified* states using explicit receipts or Apple device inventory.
- **Strict transport isolation:** The public install gateway serves only token-scoped routes for an unexpired build (install page, `.ipa`, manifest, icon, scoped status, sanitized logs, links, and single-build install-request/verification endpoints) — never pairing, private helper APIs, Simulator streams, source files, or port `8887`.
