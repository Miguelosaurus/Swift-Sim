# Releasing Swift Sim

Swift Sim coordinates four surfaces — the Mac CLI/helper package, shared agent skill/manifests, iPhone Companion, and Debug SDK wrapper — plus the separately tagged live engine fork. A release is complete only when every published artifact works together.

## 1. Prepare

1. Start from reviewed `main` with a clean worktree and zero private identifiers, keys, or unredacted logs.
2. Bump versions together across `package.json`, `package-lock.json`, `mac-helper/compatibility.json`, Companion marketing version, and all explicit plugin/marketplace manifests. Pick a Companion build number higher than every uploaded or in-flight App Store Connect build (distinct from private local builds).
3. Update engine/SDK pins only for an intentionally qualified engine release, binding exact Swift package tag, source revision, archive checksum, and negotiated capabilities. Never move an existing tag or overwrite a release asset.
4. Update [CHANGELOG.md](../CHANGELOG.md), [Setup](SETUP.md), shared skill references, [Privacy](PRIVACY.md), and [TestFlight availability](TESTFLIGHT.md#availability). Keep dated `docs/evidence/` records separate from current guides.

## 2. Qualify

- Run `npm run check` (Node 24) and `npm run check:engine-publication`.
- Run `SWIFT_SIM_DISABLE_CLIENT_AUTOCONNECT=1 swift test` and Companion Simulator tests/builds on a task-owned stock Simulator.
- Verify the clean isolated Homebrew install gate in CI (without replacing your local live helper).
- Inspect Companion UI changes in light/dark mode, large Dynamic Type, and long/error states.
- For runtime or delivery changes, collect real physical-device receipts (install, launch, and refresh verified separately) with explicit device-owner availability, and restore the test app afterward.
- Export Companion with its production App Store bundle ID and entitlements; remember a signed local `.ipa` is not an uploaded or externally available TestFlight beta.

## 3. Freeze and publish

1. Commit source changes before packaging so archive provenance matches the reviewed commit.
2. Build `swift-sim-<version>.tar.gz` via `scripts/release/create-archive.sh <version>`, verify contents and provenance, and record its SHA-256.
3. Publish the immutable `v<version>` tag and GitHub release assets, then render and commit the Homebrew formula (`scripts/release/render-homebrew-formula.sh <version>`) to `Miguelosaurus/homebrew-tap`.
4. Publishing tags/releases, updating Homebrew, uploading Companion, and changing TestFlight distribution are explicit maintainer actions — prepare artifacts and notes for review before executing, and never mutate a user's running helper during prep.
5. For TestFlight, verify processing, export compliance, external review approval, expiration, and Public Beta group membership after upload before announcing availability.

## 4. Verify and recover

- Verify published archive SHA-256, clean Homebrew install, SwiftPM resolution, and TestFlight access.
- Run a fresh-user smoke test: `setup` → Debug bootstrap → reversible cellular hot-reload edit → full signed update.
- Confirm background push claims match [Notifications — Public Beta Availability](NOTIFICATIONS.md#public-beta-availability).
- If a release regresses, stop advertising the broken path and ship a new version rather than modifying published tags or assets. Reconcile existing delivery requests before retrying.
