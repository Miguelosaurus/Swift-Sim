# Async Hot Reload

Hot reload updates your running Debug iPhone app in seconds without rebuilding or reinstalling — even when your phone is locked, offline, or in another app at the moment your agent finishes editing.

## What hot reloads vs. what needs a new build

Swift Sim classifies every change automatically before deciding how to deliver it.

### Updates live (no reinstall)
- Function and method bodies, SwiftUI layout and modifiers, computed properties, and supported accessors
- Generic/parameterized functions, actor and extension members, whole `async`/`throws` bodies, and eligible `static let` constants
- UIKit callbacks and selector targets (verified with exact class/selector proof)
- New private/internal helper functions, patch-local structs/enums/typealiases, new `.swift` files, and imports available in the app's captured SDK context
- New concrete, unnested SwiftUI views using `@State`, `@Binding`, or `@Environment`
- Adding up to 32 new `@State` properties per eligible SwiftUI view with pure literal defaults (primitives, optionals, arrays, dictionaries)

### Triggers a new signed build
- Changes to existing stored properties or type memory layout
- Changes to public or existing function/type signatures
- Macros, unsupported property wrappers, or new protocol conformances on already-installed types
- Public additions, new classes/actors/protocols, or global mutable storage
- Renaming, removing, or changing the type/default of an added `@State` field (restoring the original baseline works live)
- Non-Swift changes: assets, strings, `Info.plist`, SwiftPM packages, build settings, entitlements, or signing

Every changed member in an edit must be eligible; if any part requires a build, Swift Sim delivers a clean signed build rather than partially applying the edit.

## Preserving screen state

- **Existing SwiftUI views:** Eligible view body and helper edits refresh in place while preserving SwiftUI state tied to unchanged view identities. Standard SwiftUI identity rules still apply (changing a subtree's type or explicit `.id(...)` resets that subtree).
- **New stateful views:** Newly added concrete SwiftUI views keep their `@State`, `@Binding`, and `@Environment` values across subsequent body and helper edits (changing their stored fields or initializer requires a build).
- **Added `@State` fields:** Use ordinary `@State` and `$` bindings; values persist across live refreshes and start fresh on a full app relaunch.
- **Manual reset:** Tap **Refresh screen** in the Debug developer menu (or run `swift-sim app-tools --refresh-screen`) whenever you intentionally want to recreate the SwiftUI root.

## Working away from your app (async queue)

When you prompt your coding agent from your iPhone, your target app is naturally in the background. You never need to leave it open while edits run:

1. Swift Sim validates and queues compatible edits durably on your Mac.
2. When you unlock your iPhone and return to your Debug app (any screen), the app reconnects over your private Tailnet and applies the latest confirmed edit automatically.
3. Hot reload is only reported as complete once the app returns a verified native receipt proving code replacement, screen refresh, and an advancing revision number.

To check or cancel a waiting edit from the Mac:

```sh
swift-sim live-delivery-status --request <id>
swift-sim live-delivery-cancel --request <id>
```

## Relaunch restoration (desired source)

Confirmed live edits stay recorded on your Mac for that exact Debug binary. If you force-quit and relaunch the app while connected to Tailscale, Swift Sim automatically restores your latest live edits.

- If you relaunch offline, the app runs its installed baseline build until it reconnects to your Mac (patches are never cached persistently on the phone).
- To revert to the installed baseline on next launch:
  ```sh
  swift-sim live-desired-revoke --project "<App.xcodeproj>" --scheme "<App>"
  ```
  Then restart the app on your iPhone.

## Safety boundaries

- **Debug-only:** Hot reload never ships in Release, TestFlight, or App Store builds.
- **Private Tailnet only:** Live patches run exclusively over your private Tailscale network; port `8887` is never exposed publicly.
- **Scoped Debug linker:** Managed Debug builds scope `-interposable` to your app target's own objects and check for unresolved private self-imports before packaging. If a target hits a linker incompatibility, Swift Sim falls back to a normal signed Debug build without hot reload rather than shipping a broken binary.
