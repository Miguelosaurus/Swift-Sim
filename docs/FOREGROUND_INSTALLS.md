# Foreground Installs

Foreground installs let an integrated Debug app receive a signed update via Apple's native iOS install prompt — without copying links or switching to the Swift Sim Companion app.

## How it works

When a change requires a signed build and native Mac-to-iPhone installation is unavailable, Swift Sim automatically queues a foreground install request for the matching Debug app:

1. Your Mac compiles, signs, and stages the `.ipa` (preserving bundle ID, signing team, entitlements, and app data).
2. If your iPhone is locked, offline, or in another app, the request waits cleanly on your Mac (for up to 2 hours).
3. The next time you unlock your iPhone and open that Debug app (any screen), it requests iOS's native install confirmation prompt.
4. Tap **Install** (and **Download** if iOS asks about cellular data), then reopen the app when installation completes.

Foreground installs always require your explicit confirmation in iOS's system sheet — Swift Sim never uses silent or MDM installation, and never taps iOS system prompts with UI testing.

## Cellular vs. local network

- **Over Tailscale (including cellular):** Swift Sim prefers the paired Mac's configured private Tailscale HTTPS origin when available, so the manifest and `.ipa` stay on your private network without relying on a temporary public tunnel.
- **Without a private HTTPS route:** Swift Sim falls back to a standard temporary HTTPS install link in Swift Sim Companion.

## Manual CLI usage

Agents invoke foreground installs automatically via `swift-sim deliver-change`. You can also queue, inspect, or cancel a request directly for any ready signed build:

```sh
swift-sim request-install --build-id <build-id>
swift-sim request-install --build-id <build-id> --status
swift-sim request-install --build-id <build-id> --cancel
```

Pass `--project`/`--workspace` and `--scheme` when running outside the project directory.

### Request states

| State | Meaning |
| --- | --- |
| `waiting` | Queued; opens when the matching Debug app next reaches the foreground (expires after 2 hours). |
| `opening` / `unconfirmed` | Handoff started or reply was uncertain; inspect status before retrying. |
| `prompt-requested` | iOS accepted the install handoff; confirm **Install** on your iPhone. |
| `rejected` / `cancelled` / `expired` | Ended without installation. |

## Delivery fences

- Submitting a newer build automatically cancels unstarted older handoffs.
- While an `.ipa` download is actively streaming, the fence holds until the active transfer deadline completes or disconnects.
- After a download completes, a 3-minute post-download settling fence holds (or until device inventory confirms the new version) so Swift Sim never double-triggers an install prompt.
- Never replay delivery or start another install after a handoff may already have been submitted; inspect status first. Cancelling cannot retract an iOS system prompt that has already appeared on screen.
