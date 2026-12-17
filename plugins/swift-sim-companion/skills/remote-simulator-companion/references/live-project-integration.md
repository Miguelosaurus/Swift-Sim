# Live project integration and hot reload

Read for first-time `SwiftSimLive` setup, live-proof verification, edit-support boundaries, state-preserving refresh, added `@State` fields, cross-file additions, or desired-source management.

## First-time integration checklist

Complete every step in order. Setup readiness or an engine connection alone does **not** prove hot reload.

1. **Add the package (Debug-only):** Add the Swift Sim SwiftPM package pinned to the current release tag, link `SwiftSimLive` to the app target, and attach `.swiftSimLive()` once on the root SwiftUI view. Keep live client and compiler/linker settings Debug-only.
2. **Verify Mac prerequisites:** Run `swift-sim setup` and confirm Mac and iPhone share a private Tailnet. Keep the iPhone reachable over Apple's developer connection (USB or Xcode trusted wireless) for initial install/registration, and approve only a matching macOS development-key prompt with **Always Allow**. (Tailnet carries live patches; Apple device management is a separate lane.)
3. **Start the scoped live session:** Run `swift-sim live-start --project "<App.xcodeproj>" --scheme "<scheme>"` and check `swift-sim live-status`.
4. **Build and install the initial Debug app:**
   ```sh
   swift-sim build-device \
     --project "<absolute-project-path>" \
     --scheme "<scheme>" \
     --configuration Debug \
     --allow-provisioning-updates
   ```
   Install over any existing app with the same bundle ID, team, and entitlements to preserve data. Cold-launch the app and confirm it stays running and connects.
5. **Prove hot reload end to end:** Make one temporary body-only visible label edit and run `deliver-change --live-only`. If submission returns `queued`, confirm its terminal result with `swift-sim live-delivery-status --request <id>` until the first edit satisfies the criteria below without reinstalling. Only after confirming the first edit, restore the original label with a second `deliver-change --live-only` and confirm it reaches `hot-reloaded` at a higher revision.

### Live-proof completion criteria

A live qualification edit is proven at the CLI **only** when each `deliver-change --live-only` (or its correlated `swift-sim live-delivery-status --request <id>` check when submission returns `queued`) reaches:
- `outcome: "hot-reloaded"`,
- the correlated `delivery.requestId` (`delivery.kind: "live"`), and
- a strictly increasing `delivery.revision` across the two consecutive edits.

Internally, the helper/queue projects `hot-reloaded` only after verifying the native receipt (`applied: true`, nonzero replacements unless interposition is used, `refresh_acknowledged: true`, matching request/session/binary/digest, and advancing revision). Screenshots are not proof. Never retry a compile failure or a partial application (partial apply requires clean-session recovery).

### Debug linker safety

During a managed Debug build, Swift Sim scopes `-interposable` to the app target's `LinkFileList` objects (excluding linked static archives) and checks the binary for unresolved private self-imports before packaging. If scoped linking fails, Swift Sim falls back to a normal signed Debug archive (`archiveFallback: true`, hot reload off for that build). Never force a classic-linker flag globally or in Release. See [troubleshooting](troubleshooting.md#debug-linker-incompatibility).

## What can hot reload vs. what needs a build

| Supported live (requires matching Debug SDK/engine) | Requires a signed build |
| --- | --- |
| Function/method bodies, SwiftUI layout and modifiers, computed helpers, supported accessors | Existing stored properties / layout changes |
| Generic/parameterized functions, actor/extension members, whole async/throwing bodies, `static let` constants | Public/existing function or type signature changes |
| UIKit callbacks (verified via `replacement-proof-v3` exact class/selector/ABI evidence) | Macros, unsupported property wrappers, new conformances on installed types |
| New private/internal helpers, patch-local structs/enums/typealiases, new `.swift` files, imports in the captured SDK context | Public additions, new classes/actors/protocols, global storage |
| New concrete unnested SwiftUI views with `@State`, `@Binding`, or `@Environment` (`stateful-components-v1`) | Resources, SwiftPM packages, build settings, `Info.plist`, capabilities, entitlements, signing |
| Up to 32 added `@State` fields per eligible view with pure literal defaults — primitives, optionals, arrays, dictionaries (`added-state-slots-v1`) | Custom/effectful `@State` defaults, backing-storage access, renaming, removing, or retyping added `@State` fields (except restoring the full original baseline) |

All changed members in a patch must be covered; any unsupported member rejects the entire patch (never partially applied).

### Capture metadata updates

Additive edits require concurrency-aware capture metadata (`compilerContextProtocol: 2`). On `LIVE_COMPILER_CONTEXT_UPDATE_REQUIRED`, refresh capture metadata from the exact registered frontend map — never guess actor defaults from current project settings or rebuild solely to repair capture.

## State-preserving refresh & added `@State`

- **View preservation (`state-preserving-refresh-v1`):** Eligible concrete SwiftUI view bodies, instance methods on those view owners, `static let` constants, and accompanying patch-local helpers refresh while keeping SwiftUI state tied to unchanged view identities. Other callables reset the root; manual **Refresh screen** resets intentionally. Standard SwiftUI identity rules still apply (changing a subtree's type or explicit `.id(...)` resets that subtree).
- **New stateful views (`stateful-components-v1`):** Pinning a new concrete view's first nominal type in the running process preserves SwiftUI-owned `@State`/`@Binding`/`@Environment` values across later body and helper edits. Changing its stored fields, defaults, wrapper arguments, or initializer stops before apply and needs a build. Generic/nested components and opaque helper returns remain unsupported.
- **Added `@State` fields (`added-state-slots-v1`):** Reserved in the existing refresh hook (requires one signed Debug SDK bootstrap). Developer code uses ordinary `@State` and `$` bindings. A real app relaunch starts fresh in-memory state.

## Cross-file edits and new Swift files

Deliver multi-file and additive changes in one `--changes-manifest` operation:

- **New file:** absolute `path`, `status: "added"`, empty `beforeSource`, and `afterSource` (or `afterPath`).
- **Removed patch-local file:** `status: "removed"` and empty `afterSource` (does not delete files from the project; removing an installed baseline file still needs a build).

Initial additions must also update an existing callable consumer so native proof succeeds. Later helper-only edits automatically carry their cumulative consumers. On `FULL_CALLABLE_ORIGINALS_UNAVAILABLE`, recover exact source context rather than guessing a baseline.

## Async queue, cancellation, and desired-source restoration

- Compatible edits queue durably on the Mac while the phone is locked, offline, in another app, or the Debug app is closed, then apply when the matching Debug binary next reaches foreground/root readiness (any screen).
- Check progress with `swift-sim live-delivery-status --request <id>`. Cancel a waiting request before native apply with `swift-sim live-delivery-cancel --request <id>`.
- `applied` without `refreshed` is incomplete. Keep uncertain effects fenced in their original process until resolved by an exact native receipt, a `prepared-receipt-fence-v1` native no-effect proof (which retires unadmitted attempts cleanly), or supersession after a fresh matching process authenticates at revision `0` and prior claims expire.
- **Desired-source restoration:** Confirmed edits stay on the Mac for that exact Debug binary (outliving pending-request expiry) and restore automatically when the app relaunches and reconnects. An offline relaunch runs the installed baseline until the Mac reconnects (there is no device-local patch cache or zero-stale-frame guarantee).
- **Revoke restoration:** Run only when the user wants to return to the installed baseline on next launch:
  ```sh
  swift-sim live-desired-revoke --project "<App.xcodeproj>" --scheme "<scheme>"
  ```
  (Use `--workspace` when applicable. Revocation does not unload code already running in the current process; restart the app to revert.)
