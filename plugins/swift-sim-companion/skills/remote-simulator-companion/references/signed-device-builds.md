# Signed device builds

Read when creating or resuming a signed `.ipa`, verifying installs, handling Companion **New build**, or working with managed Cloudflare install delivery.

## Build a signed iPhone app

```sh
swift-sim build-device \
  --project "<absolute-project-path>" \
  --scheme "<scheme>" \
  --allow-provisioning-updates
```

- Use `--workspace` for `.xcworkspace` projects and repeat `--build-setting KEY=VALUE` for required Xcode settings.
- Pass `--notify-install` only when the user should open Swift Sim to install via link. Leave it off when you plan to install from the Mac with `deliver-build`.
- Only `state: ready` builds are installable.
- If a build is already ready, deliver it with `swift-sim deliver-build --build-id <id> --project <project> --scheme <scheme>` rather than compiling again (see [automatic delivery](automatic-delivery.md)).
- For explicit link handoff, return `links.universalLink` labeled **Open in Swift Sim to Install**, with `links.customScheme` as fallback. Links expire after two hours by default (`--ttl-minutes` can shorten them).

## Delivery transports

- **Default (unenrolled Mac):** Account-free Cloudflare Quick Tunnel over HTTPS (works without Tailscale).
- **Enrolled Mac (managed Cloudflare tunnel):** Uses one stable named tunnel hostname across builds with independent per-build tokens and expiries. If the route is temporarily unavailable, `deliver-change` returns `install-link-pending` with the saved `buildId` and retries automatically — do not rebuild. Pass `--delivery quick-tunnel` to force Quick Tunnel, or `--remote-base-url <https-origin>` for an existing private/custom HTTPS origin.

## Verify installation and preserve app data

- Report **Install opened** after a link handoff until trusted verification proves **Installed**.
- Verify a build on a reachable iPhone:
  ```sh
  swift-sim verify-device-build --build-id "<opaque-build-id>"
  ```
  Report its exact state: `verified`, `different-version`, `not-installed`, or `unknown`.
- Keep bundle ID, signing team, and compatible entitlements unchanged to preserve app data. Never uninstall or pass `--replace-app-data` unless the user explicitly asks for a clean install.
- Live Debug SDK observations can report **Installed & launched — last confirmed** over Tailscale across networks. Treat this as historical launch evidence for that exact Debug binary, distinct from current reachability or nearby Apple device inventory.

## Resume a failed compiler registration

If a live-enabled Debug build compiled and signed, but live compiler registration failed, keep its artifacts and run:

```sh
swift-sim resume-device-build --build-id "<opaque-build-id>"
```

Resume validates provenance, queries the original registration operation, and finishes packaging without recompiling or bumping the build number. Never edit `compilerReady`/`ready` manually or start a full rebuild solely for a pending compiler receipt. Changed or unsafe preserved inputs stop recovery safely.

## Companion library actions

- **New build** (labeled **Build Current Code** in older Companions): compiles the Mac's current working tree (including uncommitted edits) without running Git commands.
- **Create new install link**: republishes an existing saved `.ipa` without compiling.
- The Companion activity inbox shows ready builds even when a link was not shared in chat. A push or tap never proves installation.
