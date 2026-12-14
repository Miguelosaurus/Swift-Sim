# Automatic phone delivery

Read when routing signed builds automatically, checking unified delivery status, or selecting a specific iPhone target.

## How signed-build routing works

When `deliver-change` requires a signed build (default `--configuration Debug`, `--install auto`), Swift Sim routes in order:

1. **Native Xcode install** — if one unique, developer-paired physical iPhone covered by the signed profile is reachable over Wi-Fi or USB (selected by device identity and actual developer connectivity, not Wi-Fi network name). Fresh cellular developer transport is unqualified.
   - If multiple eligible phones are reachable, Swift Sim refuses to guess. Pass `--device <id>` to select one; a successful install or exact version check saves that selection for the app and signing team.
   - To link a specific Xcode iPhone for installed-version checks in Companion, run `swift-sim link-inventory-device --device <id>`, then have the user open and confirm the printed pairing-scoped link in Swift Sim Companion on that intended iPhone.
2. **Foreground install prompt** — if native installation is unavailable before submission and the target is a compatible Debug app, Swift Sim queues a foreground install request (preferring the paired Mac's private HTTPS origin when available). See [foreground installs](foreground-installs.md).
3. **Install link fallback** — if the foreground SDK/engine is unavailable or `--install link` was passed, Swift Sim returns a saved install link and sends the build-ready alert.

### Concurrent edit hold

Automatic builds snapshot project inputs before compiling. If inputs change during compilation, Swift Sim holds delivery and returns `BUILD_INPUTS_CHANGED`. Resolve the concurrent edits and run `deliver-change` again rather than forcing a mixed build.

## Deliver an existing saved build

To deliver a build that already finished without compiling again:

```sh
swift-sim deliver-build \
  --build-id <id> \
  --project "<App.xcodeproj>" \
  --scheme "<App>"
```

Use `--workspace` for workspaces and optional `--device <id>` to choose a specific iPhone.

## Check status without resubmitting

Use these read-only commands after delivery or for recovery — never as a preflight before a warm edit:

```sh
# Shared per-app status matching Companion and notification copy
swift-sim delivery-status --project "<App.xcodeproj>" --scheme "<App>"

# Specific signed-build delivery status
swift-sim build-delivery-status --build-id <id> --project "<App.xcodeproj>" --scheme "<App>"

# Specific live hot-reload request status
swift-sim live-delivery-status --request <id>
```

`delivery-status` also accepts `--workspace` or `--app-id`.

## Interpreting states

| State / field | Meaning | Next step |
| --- | --- | --- |
| `installed` | Requested version/build confirmed via device inventory or saved launch receipt (not an executable hash or guaranteed launch). | Done; report the message. |
| `install-queued` | Waiting for the matching Debug app to open in the foreground. | Tell the user to unlock and return to the app. |
| `install-prompt-requested` | iOS accepted the prompt handoff; user must still tap Install (and Download on cellular). | Wait for confirmation; never use `app-control` to tap iOS prompts. |
| `install-unconfirmed` | Native reply was lost or handoff is uncertain. | Inspect with `build-delivery-status` or `delivery-status`. Never repeat delivery, start another build, switch to OTA, or manually delete staging inputs while uncertainty remains — a version observation alone cannot authorize deleting possibly active native staging inputs; staging stays locked until inventory reconciles it. |
| `completionVerified: true` | Authoritative completion in `delivery-status`. | Only this flag proves completion; missing or stale status means uncertainty, not an empty queue. |
| `notification.code: NOTIFICATION_UNAVAILABLE` | Alert could not be sent/queued. | Report it and follow `notification.nextAction`; preserve the install state and do not repeat delivery. |
