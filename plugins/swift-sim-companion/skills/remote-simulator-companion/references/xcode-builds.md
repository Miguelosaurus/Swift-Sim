# Ordinary Xcode build history

Read only when the user wants ordinary Xcode Build/Run output recorded in Swift Sim's app library.

## Enable or remove the scheme hook

For an already registered project and scheme:

```sh
# Enable once
swift-sim integrate-xcode --project "/absolute/App.xcodeproj" --scheme "<App>"

# Remove the owned scheme actions
swift-sim integrate-xcode --project "/absolute/App.xcodeproj" --scheme "<App>" --remove
```

- Records signed Debug device identity and small metadata only (never copies archives, IPAs, or DerivedData).
- Skips Swift Sim-owned builds, Release builds, and simulators.
- Enable only for the requested project — never across unrelated projects or another task's active scheme.

## Manual import, export, and compiler qualification

```sh
# Record one signed Xcode .app explicitly
swift-sim import-xcode-build --app "/absolute/Debug-iphoneos/App.app" \
  --project "/absolute/App.xcodeproj" --scheme "<App>"

# Create a caller-owned local IPA only when explicitly needed (not a published link)
swift-sim export-xcode-build --build-id "<id>" --output "/absolute/new.ipa"

# Experimental: qualify an explicit .xcresult for live hot reload
swift-sim qualify-xcode-build --build-id "<id>" --result-bundle "/absolute/build.xcresult"
```

## Boundaries

- **Imported ≠ Installed:** Read-only imported entries have no installer button; confirm installation via exact device evidence or existing Debug SDK launch receipts, and never claim hot-reload readiness from a metadata import alone.
- **Qualification gates:** `qualify-xcode-build` requires exact phone launch proof, unchanged pre-build sources, signed output, qualified dynamic/private-import flags, `-interposable` linkage, and transactional registration. Missing context stays on the normal signed-build fallback.
- **Bounded retention:** Retires only disposable metadata (32 per app/team; 512 total). Installed, pending, compiler-owned, and artifact-backed entries are protected and fail closed at capacity — never delete Xcode-owned outputs or protected Swift Sim entries to make room.
