# Development

Contributor guide for building, testing, and qualifying Swift Sim from a local checkout. End users should install the tagged Homebrew release (see [Setup](SETUP.md)).

## Local build & checks

Requires Apple silicon, Xcode, Node.js 24.x, and Homebrew.

```sh
npm ci
npm run build
npm run check
```

Use `node dist/mac-helper/bin/swift-sim-entry.js` to test the compiled CLI directly, or `npm link` if you intentionally want to switch your global `swift-sim` binary to your local `dist/` build.

## Building the iPhone Companion

### Simulator (unsigned)
```sh
xcodebuild \
  -project Companion/SwiftSimCompanion.xcodeproj \
  -scheme SwiftSimCompanion \
  -sdk iphonesimulator \
  -configuration Debug \
  CODE_SIGNING_ALLOWED=NO \
  build
```

### Physical device
```sh
DEVELOPMENT_TEAM=YOUR_TEAM_ID \
PRODUCT_BUNDLE_IDENTIFIER=com.yourname.SwiftSimCompanion \
./scripts/ios/run-on-device.sh
```

Set `DEVICE_UDID` if multiple physical iPhones are attached. Native delivery uses `mac-helper/resources/native-install.py` for eligible signed builds.

## Validating agent integrations & live engine

All four supported hosts share `plugins/swift-sim-companion/skills/remote-simulator-companion/`. After editing the skill or manifests:
1. Validate skill frontmatter and all Codex/Cursor/Claude Code/OpenCode plugin and marketplace manifests.
2. Keep every explicit plugin version synchronized with `package.json` and `mac-helper/compatibility.json`.
3. Run `swift-sim setup` to refresh detected local hosts, and start a new agent session to load updated instructions.

Validate the Swift SDK and live router:

```sh
SWIFT_SIM_DISABLE_CLIENT_AUTOCONNECT=1 swift test
node --test test/liveReload.test.js
swift-sim classify-change --before /tmp/before.swift --after /tmp/after.swift
```

The Swift package pins an exact immutable tag of the Swift Sim InjectionNext fork bound in `mac-helper/compatibility.json`. Run `npm run check:engine-publication` before exposing any updated engine default.

## Physical-device hot-reload proof & benchmarks

Physical hot-reload proof requires two consecutive `deliver-change --live-only` edits on a real development-signed Debug app over private Tailscale — confirming the first edit's correlated `outcome: hot-reloaded`, `delivery.requestId`, and nonzero `delivery.revision` (via `swift-sim live-delivery-status --request <id>` when submission returns `queued`) before submitting the reversal — with strictly increasing `delivery.revision` values and zero rebuilds or reinstalls between edits. (Internally, the helper/queue projects `hot-reloaded` only after verifying the native receipt: `applied: true`, nonzero replacements unless interposition is used, and `refresh_acknowledged: true`.)

Run the deterministic static benchmark suites locally:

```sh
npm run benchmark:validate
npm run benchmark:static -- --output /tmp/swift-sim-static-benchmark
npm run benchmark:validate:liquid-glass
npm run benchmark:static:liquid-glass
```

Run the physical-device benchmark runner against an explicitly named, unlocked trusted iPhone:

```sh
npm run benchmark:device -- \
  --project benchmarks/fixtures/HotReloadBenchmarks.xcodeproj \
  --scheme CatalogApp \
  --device "<trusted-device-name>" \
  --build-setting DEVELOPMENT_TEAM=<your-team-id> \
  --smoke
```

See [Hot Reload Benchmark Plan](internal/plans/HOT_RELOAD_BENCHMARK_PLAN.md) and [Liquid Glass Hot Reload Coverage](evidence/LIQUID_GLASS_HOT_RELOAD.md) for benchmark scoreboards and qualification matrices. Static and Simulator runs never count as physical-device proof.

## Manual end-to-end checks

### Signed device build (no Tailscale required)
1. Run `swift-sim build-device --project <path> --scheme <scheme> --allow-provisioning-updates --delivery quick-tunnel` (add repeatable `--build-setting KEY=VALUE` if needed).
2. Confirm `state: ready`, `delivery.mode: quick-tunnel`, a `https://*.trycloudflare.com` link, and expected 2-hour expiry (or `--ttl-minutes` override).
3. Install on an iPhone with Tailscale disconnected, save recognizable app data, bump the build number without changing bundle ID/team/entitlements, and install the update — confirm UI updated and saved data remained.
4. Confirm public requests to `/api/pairing/status` or `/api/sessions/...` return `404`.

### Live Simulator preview
1. Launch an app on a booted Mac Simulator.
2. Run `swift-sim setup-status` (`ok: true`) and `swift-sim start-session` bound to that Simulator's UDID.
3. Verify local preview, open the Companion link over cellular, test touch/keyboard/rotation/reconnect, and confirm the stream stays live past one minute.

## Docs, hygiene & dependency pins

- Run `npm run check:docs` after editing Markdown to verify all relative links.
- When behavior changes, update the public guide, shared agent skill, helper output, and `CHANGELOG.md` (`Unreleased`) together.
- Never commit personal Team IDs, signing certificates, device UDIDs, private Tailnet hostnames, real tokens, absolute home paths, `.build/`, or `~/.swift-sim/`.
- **Toolchain pins:** Node 24, TypeScript 5, Prettier, ESLint's `minimatch` 11.0.10 override, and `serve-sim` are pinned deliberately; qualify compatibility (including real Simulator frames for `serve-sim`) before upgrading.
