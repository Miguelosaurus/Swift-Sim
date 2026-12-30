# Changelog

Notable changes to Swift Sim are recorded here. The project follows [Semantic Versioning](https://semver.org/) for tagged Homebrew releases.

## Unreleased

## 0.6.28 - 2026-12-29

- Make starting an approved iPhone test more reliable when readiness checks overlap. Wait for the selected app to reach the foreground after a single launch attempt.
- Recover app focus within the existing session without extending its time limit. Keep each approval tied to its own request.
- Improve Companion testing approvals, recovery after interrupted replies, Mac reconnection and install status. These iPhone changes require a new Companion build from source.
- Update a development-only lint dependency.

## 0.6.27 - 2026-12-17

- Reduce Mac helper overhead across build metadata, session state, activity, and live delivery. Speed up live patch preparation and reuse stable compiled input metadata.
- Improve App Testing session cleanup and runner status. Allow a follow-up request to wait for the active test to end, with separate owner approval for each test.
- Reduce redundant refreshes and rendering work in the Companion app. These iPhone-side changes are available in source.
- Simplify CLI help, setup guidance, and the shared coding-agent skill.

## 0.6.26 - 2026-12-09

- Wait briefly (1.5s) for live-engine and queue locks during automatic and manual compiler-cache retirement so sub-second helper polls do not defer cleanup, and report safe `code` and `reason` details when a cache is deferred.
- Report `ENABLE_PHONE_TAILSCALE` / `LIVE_PHONE_TAILSCALE_OFFLINE` and send a single phone alert when a waiting hot reload is blocked by the exact paired iPhone being offline in Tailscale, while keeping the edit queued to apply on reconnect.

## 0.6.25 - 2026-12-09

- Restore build-ready phone notifications for direct `swift-sim build-device` runs and `request-install` `waiting` queues while keeping `deliver-change --install auto` deferred during native installation.
- Supersede stale `waiting` foreground install requests for resolved or strictly older builds of the same app and device via the live engine's `cancel` RPC, and report actionable `conflictingBuildID`, `conflictingState`, `resolvesAt`, and command guidance for genuine or handed-off conflicts.

## 0.6.24 - 2026-12-09

- Unify app-testing approval under a single **Allow testing** button: pre-check runner readiness, explain upfront when iOS must open the testing app for UI Automation authorization, extend pending request expiry during preparation (capped at 15 minutes from creation), skip preparation when the runner is already ready, and resume authenticated approval automatically on return.

## 0.6.23 - 2026-12-09

- Match offline `request-install` launch history by bundle ID, signing team, and recorded device identity across checkouts and worktrees while keeping the saved build's own project/scheme scope check intact.

## 0.6.22 - 2026-12-09

- Give the running Debug app time to finish its identity handshake, and report the exact app context check that failed with expected and observed values.
- Keep ready builds visible in Swift Sim without sending an install alert while the Mac handles delivery.
- Show the build failure reason when an alert is delivered or opened in Swift Sim.
- Keep the iOS installer handoff visible when a background status check briefly loses its connection.
- Keep testing approval in Swift Sim when the runner is ready. Prepare a cold runner before asking for approval.

## 0.6.21 - 2026-12-01

- Install finished iPhone builds over the Mac's private Tailscale route when Cloudflare refuses the temporary link.
- Report Cloudflare's current rate-limit response instead of "Tunnel exited before expiry".

## 0.6.20 - 2026-12-01

- Fix Release builds of apps that depend on SwiftSimLive.

## 0.6.19 - 2026-11-30

- Restore connections from iPhone Debug builds with frame timing enabled.
  Existing SwiftSimLive 0.6.18 builds reconnect after the Mac engine updates.
- Let updated Debug builds receive frame-timing commands and record a scroll trace.
- Restore the 1.4-second glow sweep and reveal updates when the ripple starts.
- Show the active app and lease deadline while a test owns the iPhone. Agents
  can queue the next request for a separate approval.
- Release the lease when the runner stops. The updated optional runner stops
  after five minutes without app testing commands.
- Wait for Companion's approval screen to be active before authenticating
  and opening the testing runner.

## 0.6.18 - 2026-11-30

- Measure display-link timing around an approved app-control scroll. The private
  trace records each callback and reports long intervals and estimated missed
  callbacks without requiring an Instruments connection.

## 0.6.17 - 2026-11-29

- Restore the original clockwise glow and refracting hot reload ripple.
- Start the sweep after the patch is confirmed and reveal the update after the ripple.

## 0.6.16 - 2026-11-29

- Start the hot reload glow when the patch reaches the iPhone.
- Keep the previous screen visible until the ripple finishes.
- Prepare edits to large Swift files faster.

## 0.6.15 - 2026-11-29

- Keep hot reload moving through slower updates and show when application
  cannot be confirmed. Stale Mac observations refresh quietly.
- Keep native replacement verification off the app's UI thread and allow
  individual queued updates to be cancelled before application.
- Fix SwiftSimLive Debug builds for iOS Simulator while keeping the iPhone
  hot reload reveal tied to the final ripple frame.
- Show progress from the first Allow Testing tap, require device
  authentication before approval, and recover the stop control if the
  Mac accepted an approval whose response was lost.
- Open each testing request from its own notification and show when the
  current test has ended.

## 0.6.14 - 2026-11-29

- Keep the previous iPhone screen visible through the hot reload ripple. Show
  the updated screen when the ripple finishes.
- Open the exact build when tapping its ready notification, even if Swift Sim
  was showing an older install request.

## 0.6.13 - 2026-11-28

- Refresh the paired iPhone app library while Swift Sim is open so ready builds
  appear without opening a link. Link the iPhone to its exact Xcode device
  to show its current installed versions, including installs from Xcode.
- Reuse a named Cloudflare Tunnel on enrolled Macs, keep each build's link
  expiry independent, and retry delivery from the saved signed build. Report
  Cloudflare rate limiting when a temporary Quick Tunnel cannot start.

## 0.6.12 - 2026-11-25

- Scope Debug linker interposition to app objects so native dependencies can
  link safely. When a live build is incompatible, Swift Sim verifies a signed
  Debug archive before offering it with hot reload off.
- Install over the existing app through Xcode, including when the app is closed.
  Multi-device profiles require an explicit or previously verified iPhone,
  and install receipts and download checks are scoped to the intended device.
- Restore a stopped live engine only for its saved project and private host.
  After upgrading from a legacy session, run `swift-sim live-start` once for the
  project and scheme to record that scope.

## 0.6.11 - 2026-11-17

- Route `build-device` and `resume-device-build` through the helper entrypoint
  that confirms Companion announcements. Failed confirmations preserve a
  redacted reason in the build log.
- Restore a stopped engine for a previously prepared Debug install session
  when the exact scope and private route still match. A verified Release
  install gets link guidance instead of retrying a stale Debug session.

## 0.6.9 - 2026-11-17

- Confirm ready-build announcements after saving the inbox and queued alerts,
  without waiting for APNs. A slow provider no longer causes a false
  notification-unavailable warning; the helper keeps sending queued alerts.
- Report an unavailable Mac live engine separately from an engine that lacks
  foreground-install support, and preserve the reason and next action when
  saved-build delivery is blocked.

## 0.6.8 - 2026-11-16

- Ready device builds start a stopped Mac helper through the shared delivery
  recovery path and publish Companion activity and configured push alerts.
  If publication is unavailable, delivery keeps an explicit check-Mac action.
- Expired, superseded and inventory-proven install records no longer block
  later installs indefinitely. Active IPA transfers stay fenced; completed
  transfers wait at most 180 seconds or until matching or newer inventory proof.
  Blocked results include a reason, next action and resolution deadline when known.
- `swift-sim update` explains non-Homebrew installations and Homebrew tap trust
  failures with the command to run next.
- Background reconciliation logs timestamped, redacted causes with bounded
  repetition and a recovery message.
- Engine and SDK engine dependency remain pinned to 0.5.10.

## 0.6.7 - 2026-11-14

- Agents can operate the Debug app they are building: `swift-sim app-tools`
  gains `--tap <eN|x,y>`, `--tap-label`, `--long-press`, `--swipe`, `--scroll`
  and `--type`. Touches are synthesized inside the app, need no test runner or
  phone setup, and work with SwiftUI and UIKit controls.
- Each action waits on the phone for the screen to settle and returns the new
  element list, so the next step needs no separate screen read. Element IDs are
  accepted only from the latest read of the same app process, within 60 seconds.
- Engine 0.5.10 adds the input tools (capability `developer-input-v1`).
- The manual storage cutover, rollback commands and Phase 4 diagnostics are
  removed; automatic SQLite migration from 0.6.6 stays.
- Setup treats an already-enabled Claude Code plugin as configured.

## 0.6.6 - 2026-11-14

- Hot reload decides with a SwiftSyntax classifier shared with the patch
  compiler, closing eleven structural edits the old lexical classifier let
  through. Changed `static let` constants hot reload with state kept.
- The first edit to a file that was uncommitted at build time no longer needs
  `--before`. Builds that pass their signing team on the command line keep hot
  reload, and builds report when state preservation is off.
- The reload glow is a steady progress bar for the whole edit, starting when the
  Mac compiles. The new screen appears behind a refracting ripple, rendered off
  the main thread. The glow follows the real screen or window shape.
- Engine 0.5.9: faster reconnect after unlock or network changes, and text
  size and layout direction developer tools.
- A queued edit that fails later is reported to the agent on its next delivery
  and explained in Companion. Edits queued before an app relaunch no longer wait
  for a force quit.
- Existing installs move to SQLite storage automatically, keeping the JSON files
  as backups for 30 days. Compiler cache cleanup keeps running meanwhile.
- About 11,000 lines removed, including the legacy JavaScript patch generator,
  the Rust prototype and experimental scripts. A production line budget now
  guards against regrowth.

## 0.6.5 - 2026-11-09

- Add redacted Git-history secret scanning and dependency auditing to CI. Remove
  owner-specific fixture paths and clarify private security reporting.
- Update the supported lint toolchain and vulnerable transitive dependencies.
  Update the optional Simulator provider to 0.1.49, including upstream access
  controls and scoped helper shutdown fixes.

- Restore the brighter tinted-glass cards. Group app identity and latest-build
  status in one panel, with separate Install update and Test with agent buttons.
  Keep New build compact beside history and explain it before starting.
- Shorten Companion copy and group setup, connection and notification details
  behind disclosures. Keep permission, installation and uncertainty checks intact.

- Polish Companion action colors, Dynamic Type, long app names, dark surfaces,
  card shapes, link-entry scrolling and activity detail hierarchy while keeping
  the existing navigation and visual direction.
- Clarify contribution/testing boundaries, PR and issue templates, release
  gates and third-party provenance. Run isolated Swift SDK tests in CI.
- Make first-use connection and notification copy reflect the actual available
  state. A missing/unknown Mac sender no longer suggests that iPhone permission
  alone enables background push; in-app activity remains available.
- Lead the empty, unpaired app library with Connect your Mac, keeping the
  existing install-link fallback one tap away.
- Update public setup, delivery, SDK recovery, retention and privacy guidance to
  the published component contract. Track TestFlight availability from Apple's
  actual processing and external-review state; 0.6.5 (15) is awaiting review.
- Include the linked public privacy, security, distribution and contributor
  guides in the installed Mac package.

## 0.6.4 - 2026-11-08

- Bind release archives to their source checkout and reject version mismatches,
  including when the release script runs from another package's directory.
- Recover a hot-reload handoff lost before native admission without restarting
  the app. A negotiated native receipt fence permanently rejects the old attempt
  before the same immutable edit can retry. Already admitted edits reconcile by
  receipt and never replay. Reuse the existing bounded ledger and recovery turn;
  normal hot reload and notification polling gain no new round trip or timer.
- Reuse resolved Xcode build settings when selecting Debug live instrumentation,
  avoiding a duplicate package-resolution preflight that could omit hot reload
  from a cold signed build.

## 0.6.3 - 2026-11-08

- Add explicit agent-handled delivery recovery, reusing existing request IDs,
  source snapshots and receipts. Recover a stopped owned helper or validated
  stopped engine session; defer busy work and preserve uncertain results. No
  new SDK code, watcher or warm-path/notification polling work.

## 0.6.2 - 2026-11-07

- Make setup use one matching component contract and a transactional engine
  installer with bounded downloads, checksum/signature checks, exact rollback
  and interrupted-update recovery. Diagnose local compatibility separately
  from actual phone proof; preserve explicitly selected local engines.
- Share truthful delivery status and the next action across the app library,
  app page, notification copy and `delivery-status` agent command. Reuse existing
  queues and refresh cycles. An uncertain handoff stays uncertain; an already
  installed build no longer emits a ready-to-install notification.

- Add opt-in foreground install requests through the existing Debug connection,
  retaining native iOS confirmation without App Testing. Requests wait on
  existing connection events, fence uncertain handoffs against replay, and never
  claim installation from a URL-open callback. Zenics cellular qualification
  passed over private Tailscale delivery; normal delivery and notifications are
  unchanged. Reject unparsed engine ownership records before replacement so a
  direct module caller cannot silently leave the old phone listener running.

- Make the whole Latest Build card tappable, including its padded area, and
  prevent a late notification refresh from overriding newer navigation.

- Open the app's current build/history page from build and hot-reload
  notifications, clearing old activity sheets and keeping installation explicit.

- Make the entire visible install/link button tappable, add pull-to-refresh to
  the app library, and describe installer handoff as a request rather than proof
  that iOS displayed its prompt.

- Correct implementation-local binding classification, preserve storage and
  nominal-type fences, reject incomplete queued replacement bundles, and explain
  the specific file/member that needs a signed build. Device qualification is
  recorded in the local-binding evidence before this candidate is enabled.

- Keep production Swift Sim Companion updates visible in Apps while retaining
  internal QA hiding, and identify the target app in build notification titles.

### Added

- Forward existing post-action settling feedback to agents during optional
  iPhone testing. Open, tap, type and scroll report settled, unconfirmed or
  unavailable with bounded visual-change/timing fields. No extra phone calls,
  waits, app update, hot reload or notification work is added.

- Recover lost hot-reload confirmations automatically after reconnect, using a
  bounded lookup of the phone's existing receipt. No patch retransmission,
  duplicate refresh, new poller or notification-cadence change; unknown results
  stay fenced. The recovery protocol needs one matching Debug SDK update.

- Hot reload new `@State` fields on eligible installed and pinned SwiftUI views
  after one Debug SDK bootstrap. Ordinary State/bindings use a lazy view-local
  slot with bounded literal value support; existing layout and unsupported
  migration fences remain. No polling, value upload or notification changes.

- Explicit optional testing-runner setup using pinned assets and existing
  development signing, plus a small runner variant with a phone-enforced
  ten-minute lifetime. The client validates the capability and never extends
  it on reconnect. No testing worker or library enters normal delivery/apps.

- An explicit App Testing launch/return flow in the companion, with **Test with
  Agent** on each app page, and an on-demand authenticated `app-control check`.
  Callback correlation prevents old or unrelated return links from counting as
  a launch receipt; a receipt never grants input or proves Mac connectivity.

- Optional `app-control` commands for explicit iPhone testing over Tailscale with
  the separately installed iCTRL runner. Native inspection, scoped taps, typing,
  scrolling and local screenshots use bounded sessions and explicit shutdown.
  No app SDK, helper startup, hot reload or notification hooks are added.

- Debug hot reload feedback with a clockwise reveal of flowing teal edge light,
  soft inward bloom, and a held final gap that closes only after confirmed refresh.
  The exact contact frame starts a broad refractive live-glass wave, with
  motion/transparency fallbacks and UIKit-safe touch handling.
  Sweep pacing learns recent successful native stage timings and adjusts speed
  continuously instead of sprinting to the final gap and waiting there.
  The teal glow now has a noise-deformed edge and independent moving color pools;
  completion sends a stronger outward-and-back displacement wave through a
  bounded temporary app capture, with touch handling preserved.
  The finish is tuned to be slightly quicker and gentler, with a softer startup
  surge and less inward reach from the teal glow.
  An immediate native glow preserves the top-center start while the procedural
  renderer prepares its first frame, without shifting the outline/ripple clock.
  Fast reloads retain a readable 1.4-second minimum sweep instead of flashing
  the outline; native application stays immediate and the ripple starts at contact.
  Cold renderer/capture preparation no longer consumes that sweep. A separate
  visual clock limits catch-up after stalled frames and avoids the startup blob.
  The Metal renderer now advances the glow, soft reveal and ripple together in
  one scoped display loop, removing the per-frame SwiftUI mask handoff.

- Real app icons in the library, app history and install screens, extracted during
  packaging and cached as bounded thumbnails for offline use.
- Clearer version/build and status rows, Debug/Release history labels, and recent
  builds first with older history collapsed. Latest build precedes full rebuild.

- Durable Companion activity inbox and per-Mac notification preferences, with
  optional direct APNs delivery for ready builds, queued edits and attention.
  Authenticated taps refresh current state; cancelled or superseded work cannot
  produce a pending alert. APNs acceptance does not claim display or application.
- Exact Debug build launch history from the private live client, including across
  networks over Tailscale, without requiring nearby Apple device inventory.
- Debug-only host-app hot reload feedback tied to native request and refresh
  receipts. Updated SDK dependency to immutable revision `43966021a3782af65ecc9e594c7e7a7e3cbf409e`.

- Asynchronous live-delivery candidate: immutable durable intents, offline
  dynamic-replacement preparation, native reconnect/receipt fences, live-only
  mode, and explicit queue status. Requires the matching local engine/SDK
  candidate; no new public engine binary release is implied.
- Interactive one-time `swift-sim pair --qr` invitations with bounded TTLs,
  private-Tailnet handoff, and a native **Scan Pairing QR** flow.
- A secure invitation exchange that keeps the durable pairing token out of the
  QR payload and verifies the helper before the companion saves the Mac.

### Documentation

- Separated first-time live bootstrap and physical apply/refresh proof from
  ordinary warm edits, with targeted helper and Debug linker recovery.
- Documented QR pairing, camera/link fallback, invitation lifecycle, route
  boundaries, privacy handling, and beta coverage.
- Reworked the README as a product overview, added a documentation guide,
  simplified setup and troubleshooting procedures, and separated engineering
  evidence from internal plans and review history.

### Fixed

- Show Build installed for confirmed versions, including Swift Sim's own exact
  running build without nearby Mac verification. Keep install handoffs synchronous
  and block duplicate/stale callbacks until iOS responds.
- Preserve installation observation timestamps so newer confirmation or negative
  evidence can resolve stale cached status for the same exact build.

- Read build display names from the packaged app instead of preferring internal
  target names or IPA filenames.
- Use app-focused notification copy for successful changes, ready installs,
  waiting updates and failures. Refresh wording without replaying old alerts or
  dropping pending sends. Report APNs acceptance separately from phone receipt.
- Confirm before Build Current Code starts a full signed build; explain that it
  includes uncommitted Mac changes and still requires iPhone install approval.
- Make stopped/unreachable live engines and stale delivery-worker heartbeats
  actionable in queued status, while preserving normal offline phone waiting
  and native receipt requirements.

- Keep expired, superseded and unavailable history updates out of foreground
  popups so an older build cannot show a misleading error during a new install.
  Their actual status remains visible in history and build details.

- Keep activity history collapsed after the five newest items so Notifications
  settings stay easy to reach. Applied hot reload alerts now default on, with
  a one-time upgrade for the original unchanged default preference profile.

- Preserve explicitly selected manual signing profiles and certificates during
  IPA export, including push-enabled OTA updates without an Xcode account.

- Register complete live compilation maps transactionally with bounded receipt
  recovery, and resume packaging a preserved signed Debug build without
  recompiling. Install creation uses generic iOS even when provisioning updates
  are enabled, so an unavailable paired phone cannot select its destination.
- Recover cumulative live intent after a verified fresh Debug process even
  when the previous process lost its acknowledgement; preserve same-process
  ambiguity. Retain confirmed desired source and removals independently of
  pending expiry, with explicit restoration revocation and offline limits.
- Recognize generated Swift dynamic-replacement symbols in the matching Debug
  SDK instead of reporting a visible replacement as unapplied.
- Kept compatible disconnected edits out of full-build fallback. Preserved
  fallback routing reasons, classified CodeSign/storage failures, and retried
  terminal metadata persistence without rebuilding after retention/save errors.
- Detect known private self-import linker failures in managed Debug builds
  before packaging an install, while preserving an explicitly selected linker.
- Report typed, sanitized helper health failures consistently across delivery,
  setup and doctor without treating every failure as missing setup or requiring
  a fresh agent session.
- Preserved live-engine ownership metadata when the child-runtime hardening
  wrapper and live-engine launcher are installed together, so `live-start` can
  publish and later verify the exact engine process.
- Bounded live compiler registration separately from fast engine status probes,
  preserving module and command context when a large Swift compilation times
  out.
- Deferred delivery-reference cleanup while the device-build state lock is held,
  keeping the helper alive so the next maintenance interval can retry.
- Recovered Homebrew setup from an owned stale helper listener after an address-
  in-use restart failure.

## 0.6.1 - 2026-08-02

### Added

- A classifier-first `swift-sim deliver-change` fast path that gives agents one
  compact command for hot reload or a signed-build fallback, with correlated
  live proof and bounded recovery.
- Lazy-loaded agent references and deterministic transcript contracts so the
  normal edit loop stays short while setup, Simulator, build, and troubleshooting
  guidance remains available when needed.
- Documented the immutable SwiftPM revision required by the Swift Sim engine fork
  until a matching semver dependency is available.
- Local corpus, static-safety, package, and native Simulator release gates for
  the fast path.

## 0.6.0 - 2026-08-01

### Added

- A deterministic 240-case hot-reload benchmark with conservative edit-set routing, schema validation, static safety scoring, semantic case/revision markers, and an injected physical-device runner.
- Unsigned iOS Simulator fixture builds for Catalog, State, and Architecture workloads plus resumable sanitized JSONL reports.
- A supplemental 34-case Liquid Glass corpus covering 27 current SwiftUI glass and adjacent system-surface edits plus seven structural rebuild controls.
- A focused physical Liquid Glass gate covering 27/27 hot edits and 27/27 baseline restores with zero fallbacks, timeouts, or partial applications (724 ms median, 930 ms p95).
- A 31-case native SwiftUI system-surface corpus covering menus, presentations, navigation, controls, lists, forms, search, and toolbars, with seven explicit rebuild controls.
- A clean physical native-surface gate covering 24/24 hot edits and 24/24 baseline restores with zero fallbacks, timeouts, or partial applications (1,010 ms median, 1,214 ms p95), plus lane-aware full core workload commands.
- A supplemental `mechanisms-2` corpus and `MechanismApp` fixture covering fourteen generated replacement forms, including actor, extension, `ViewModifier`, Observation, explicit accessors, property-wrapper, initializer/subscript body folds, generic and parameterized functions, async/throws interposition, and UIKit callbacks, plus three explicit rebuild controls.
- True atomic multi-file dynamic replacement bundles: dynamic-only edits compile into one signed dylib and use one engine request; async/interposition edits retain a sequential, partial-application-aware fallback.
- Production live-session recovery: one bounded restart/reconnect/retry for transient readiness, timeout, load, and refresh-acknowledgement failures, while compile failures and partial applications fall back immediately.
- Physical mechanism evidence for 14/14 hot edits and restores with two recovered transport diagnostics (665 ms median, 1,713 ms p95).

## 0.5.0 - 2026-07-22

### Added

- A user-transparent headless live engine that Swift Sim provisions, verifies, launches, and configures without a separate Mac app workflow.
- Deterministic compiler-command capture and source injection with request-correlated completion in place of file-watcher timing.
- Private Tailscale userspace forwarding for remote iPhones that are not on the Mac's Wi-Fi.
- Compiler-supported SwiftUI dynamic replacements with a root-revision acknowledgment, so zero-effect patches fail without screenshot analysis.
- Physical-iPhone end-to-end proof over a private Tailnet, including two consecutive acknowledged SwiftUI replacements in under one second each without rebuilding or reinstalling the app.
- Multi-file hot reload routing that patches implementation-only Swift changes together and sends the entire edit through a signed rebuild when any file changes structure.

### Changed

- Pinned the live client to Swift Sim's thin `swift-sim-engine` fork while keeping upstream changes mergeable.
- Made setup, doctor, build metadata, and agent routing describe one Swift Sim feature instead of exposing the underlying engine.
- Made live-enabled Debug builds fully managed: Swift Sim supplies the compiler/linker settings, uses Xcode's Debug dylib layout, and packages the signed app as a regular IPA.
- Made first-time development provisioning select a reachable physical iPhone so Xcode can register it automatically, and made userspace Tailscale discovery fail fast instead of hanging behind a stale system CLI.
- Updated the pinned engine to avoid multicast loops on Swift Sim's explicit Tailnet route and to sign physical-device patches without blocking its main queue.
- Bounded stale live-engine logs on restart so a transport failure cannot leave an unbounded diagnostic file.
- Added a noninteractive signing preflight before engine startup, avoiding a delayed first-patch failure when macOS has not granted private-key access.
- Bounded persisted device-build logs and throttled progress writes to keep long Xcode builds responsive.
- Preserved enclosing `@available` annotations when compiling generated dynamic-replacement extensions, allowing iOS 26-only SwiftUI bodies to hot reload from apps with older deployment targets.
- Switched Homebrew releases to checksum-pinned, explicit GitHub release bundles that are never replaced in place.

## 0.3.0 - 2026-07-18

### Added

- Debug-only remote iPhone hot reload over a private Tailnet using the new `SwiftSimLive` root modifier and pinned InjectionNext engine.
- `live-status`, `live-start`, `classify-change`, and `route-change` commands for setup diagnosis and automatic hot-reload-versus-rebuild routing.
- A conservative Swift declaration-surface classifier with normal signed-build fallback for structural and non-Swift changes.
- A native Live Edits card for compatible Debug builds in the iPhone companion.
- Automatic background reconciliation of requested iPhone installs with exact version and build matching.
- In-app creation of a fresh install link after an existing link expires.
- Native iOS regression tests for install-state behavior and paired-Mac fallback.
- First-run actions for pasting install and Simulator links.
- Public contribution, conduct, security, issue, and pull-request guidance.

### Changed

- Expanded the shared agent contract so Codex, Cursor, Claude Code, and OpenCode select the live lane only when it is safe and provably connected.
- Reworked the iPhone install screen around plain-language status, app-data behavior, link availability, and optional technical details.
- Simplified app-library, history, Simulator, and Mac-connection copy.
- Made the install handoff resilient to the initial status refresh and external iOS URL callback, so the first tap can complete the install flow.
- Added repeated `--build-setting KEY=VALUE` overrides for device builds and documented the shared signing/build-metadata behavior.

## 0.2.3 - 2026-07-05

- Made Homebrew releases and installed agent integrations reproducible from one versioned package.

## 0.2.2 - 2026-07-05

- Released the version-matched Swift Sim integration across Codex, Cursor, Claude Code, and OpenCode.

## 0.2.1 - 2026-07-03

- Rebound Codex installation to the packaged Swift Sim marketplace and aligned the companion release.

## 0.2.0 - 2026-07-03

- Added the app library, build history, signed iPhone delivery, and production build timestamp handling.

## 0.1.0 - 2026-07-03

- Initial tagged release.
