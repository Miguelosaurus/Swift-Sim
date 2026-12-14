# Foreground install requests

Read when delivering a signed update directly to an integrated Debug app via Apple's in-app install prompt (no link copy or Companion navigation needed).

## Prerequisites

- Matching Debug SDK (`SwiftSimLive`) and Mac engine.
- A signed, unexpired ready build that preserves bundle ID, signing team, entitlements, and app data.
- For cellular delivery over Tailscale, build with the paired Mac's existing private HTTPS origin (`build-device --remote-base-url <origin>`). Reuse the configured Tailscale HTTPS route — never publish port `8887` or invent an origin. If no safe origin is available, fall back to a normal install link.

## Queue, inspect, and cancel

From the matching project directory (or pass `--project`/`--workspace` and `--scheme` from elsewhere):

```sh
# Queue the ready build once
swift-sim request-install --build-id <saved-build-id>

# Check status without resubmitting
swift-sim request-install --build-id <saved-build-id> --status

# Cancel a waiting request (cannot retract a prompt already handed to iOS)
swift-sim request-install --build-id <saved-build-id> --cancel
```

The helper targets the connected Debug binary, or falls back to the latest unambiguous verified launch history for that bundle, signing team, and device across checkouts. A compiler capture alone never proves which binary is installed. If launch history is missing or ambiguous, follow the returned action to have the user open the Debug app once — do not reinstall or guess a binary.

## States and user guidance

| State | Meaning | Agent action |
| --- | --- | --- |
| `waiting` | Queued; wakes when that exact Debug app reaches foreground/root readiness (any screen). Expires on delivery or after 2 hours; do not auto-renew. | Tell the user: *"Update queued. Unlock your iPhone and return to the app to confirm the install prompt."* |
| `opening` / `unconfirmed` | Handoff may have occurred. | Inspect status; do not replay or clear its fence. |
| `prompt-requested` | iOS accepted the install URL — not proof that the prompt appeared or installation finished. | Ask the user to confirm Install (and Download if asked on cellular), then reopen the app when verification is needed. Never use `app-control` to press iOS prompts. |
| `rejected` / `cancelled` / `expired` | Terminal without installation. | Report status and follow `nextAction`. |

Repeating `request-install --build-id <id>` returns the original receipt rather than creating a second request.

## Fences and supersession

- A newer build automatically revokes unstarted older handoffs.
- Active IPA download streams fence until they finish or expire; completed downloads fence for 3 minutes or until same-or-newer device inventory proves completion.
- Follow `code`, `nextAction`, and `resolvesAt` (1-day tombstone retention is not an active fence).
- Offline cancellation/pruning requires a provably stopped engine. Native install uncertainty resolves only via same-or-newer inventory proof, never by expiry alone.
- This is a manual-confirmation iOS handoff, not silent/unattended installation (MDM/managed-app distribution is outside Swift Sim).
