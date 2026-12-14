# Pairing and session links

Read when pairing an iPhone with the Mac helper, relinking, scanning a QR invitation, or formatting a Simulator session link.

## Pairing links vs. Simulator session links

- **Pairing links** teach the Companion app which Mac helper to trust (durable credential).
- **Simulator session links** open one opaque Simulator stream. A valid session link does **not** mean the Companion is paired.

## Pair the Mac helper

1. Verify the private route first:
   ```sh
   swift-sim setup-status
   ```
   Require `ok: true` with the intended Tailscale hostname and private Serve URL.
2. Generate a pairing handoff:
   ```sh
   swift-sim pair        # machine-readable links
   swift-sim pair --qr   # interactive 5-minute single-use QR code (--ttl-minutes 1..15)
   ```
3. Return `links.universalLink` labeled **Pair Swift Sim Companion**, with `links.customScheme` as fallback if universal links open Safari.
   - For QR pairing, instruct the user to open **Mac connection → Scan code** in Companion (fallback: **Open or Paste Pairing Link** if camera access is unavailable).

### Completion criterion

Opening a link does not confirm pairing. Wait until Companion verifies `/api/pairing/status` and shows a **green** status dot:

| Status color | Meaning |
| --- | --- |
| Gray | No Mac paired |
| Yellow | Checking helper reachability |
| Green | Paired helper reachable |
| Red | Paired helper unreachable (or expired/rejected token) |

### QR invitation rules

- Single-use and expires in 5 minutes by default (`--ttl-minutes 1..15` applies only with `--qr`).
- Companion exchanges the invitation over the shared private Tailnet for the durable pairing credential after verifying the helper.
- Retrying a claim with the same client nonce is idempotent; an expired or already-used invitation needs a fresh `swift-sim pair --qr`.
- Treat QR codes and pairing links as bearer secrets — never paste them into issues, logs, docs, or screenshots.

## Simulator session links

For a requested Simulator session, return only the opaque `links.universalLink` labeled **Open Simulator in Companion App** (plus `swift-sim://session/...` as fallback when HTTPS opens in a browser). Keep local paths, ports, Simulator UDIDs, process IDs, and unredacted tokens out of chat.
