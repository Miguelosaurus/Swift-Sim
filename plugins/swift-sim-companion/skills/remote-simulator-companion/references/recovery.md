# Blocked-delivery recovery

Read only after a blocked delivery (`normalWaiting: false` with `CHECK_MAC` or `CHECK_MATCHING_BUILD`, or a pre-admission helper failure). Never run as a warm-edit preflight.

## Run recovery once per incident

```sh
# For an existing pending/blocked request
swift-sim recover-delivery --request "<existing-request-id>"

# For a helper health failure before admission (no request ID yet)
swift-sim recover-delivery --project "<App.xcodeproj>" --scheme "<App>"
```

Use `--workspace` when applicable.

- When invoked by project/scheme, recovery looks for a unique existing pending request first; ambiguous or mismatched targets require `--request <id>`.
- A scoped helper start with no pending request returns `RECOVERY_READY`, not delivery success.

## Pre-admission vs. post-admission retry rule

- **Safe to retry `deliver-change`:** Only when the first call proved failure at the helper health check *before* admission.
- **Inspect, do not resubmit:** If an enqueue reply was lost or a request ID already exists, check `live-delivery-status` / `delivery-status` rather than submitting a second edit.

## What `recover-delivery` does (and won't do)

- **Repairs:** Restores an absent owned helper, reconciles an incompatible owned helper, restarts a stale idle delivery worker, or starts a matching stopped live engine using the existing validated session, installed component, and private route. Preserves source snapshots, claims, and native receipts; defers restarts while builds, compilation, or application are active.
- **Does not:** Submit edits, start builds, install components, renew links, force-stop an active/unreachable engine, change pairing/Tailscale routes, or start App Testing.

## Act on `nextAction`

Follow the single returned `nextAction`:

| `nextAction` | Owner | What to do |
| --- | --- | --- |
| `wait` | Agent / User | Active work is in progress; let it finish. |
| `open-app` | User | Ask the user to return to the Debug app (or turn on Tailscale on iPhone if `LIVE_PHONE_TAILSCALE_OFFLINE`). |
| `check-status` | Agent | Read `live-delivery-status` or `delivery-status`. |
| `check-mac` | Agent | Diagnose Mac-side helper, engine, signing, or capture mismatch via `live-status` / build logs — do not guess context. |
| `continue-edit` | Agent | Safe to proceed with the edit workflow. |

Handle Mac-side actions yourself; ask the user only for an iPhone action or a local macOS credential prompt. Only an exact native applied+refreshed receipt returns `completionVerified: true` — repairs and reconnects alone never prove application.

## Fenced uncertain attempts (`prepared-receipt-fence-v1`)

With matching receipt-fence SDK and engine, an uncertain attempt can recover without restarting the app:

- The receipt query atomically retires an attempt that never entered the native loader.
- Only that exact native no-effect proof allows the same request, snapshots, and prepared image to retry with a new attempt token (delayed copies of the retired attempt are rejected).
- Already-admitted loads are never cancelled or replayed; older clients keep the read-only receipt path.
