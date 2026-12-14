# Xcode Build History

Optionally record ordinary Xcode **Build / Run** Debug device builds in Swift Sim's app library — without copying archives, `.ipa` files, or DerivedData.

## Enable automatic recording for a project

Run once for an already-registered project and scheme:

```sh
swift-sim integrate-xcode \
  --project "/absolute/path/to/App.xcodeproj" \
  --scheme "App"
```

This adds a lightweight Debug post-build action to the selected Xcode scheme. Swift Sim skips Release builds, Simulator builds, and builds already owned by Swift Sim.

To remove the hook cleanly:

```sh
swift-sim integrate-xcode \
  --project "/absolute/path/to/App.xcodeproj" \
  --scheme "App" \
  --remove
```

## Manual import, local IPA export, and qualification

```sh
# Record a single signed Debug .app bundle explicitly
swift-sim import-xcode-build \
  --app "/absolute/path/to/Debug-iphoneos/App.app" \
  --project "/absolute/path/to/App.xcodeproj" \
  --scheme "App"

# Package an imported build into a local .ipa (stays on your Mac; not published)
swift-sim export-xcode-build \
  --build-id "<build-id>" \
  --output "/absolute/path/to/App.ipa"

# Experimental: qualify an explicit .xcresult bundle for live hot reload
swift-sim qualify-xcode-build \
  --build-id "<build-id>" \
  --result-bundle "/absolute/path/to/build.xcresult"
```

## What to expect

- **Read-only history:** Imported Xcode builds appear in your library for version tracking, without an installer button. Importing metadata does not prove the build is installed on your phone or ready for hot reload.
- **Qualification requirements:** `qualify-xcode-build` only enables hot reload when exact phone launch proof, unchanged pre-build sources, signed output, `-interposable` linkage, and compiler registration all verify cleanly; otherwise Swift Sim stays on normal signed builds.
- **Bounded storage:** Metadata retention is capped at 32 disposable entries per app/team (512 total). Installed, pending, compiler-owned, and artifact-backed entries are protected and never deleted automatically.
