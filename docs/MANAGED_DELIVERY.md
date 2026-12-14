# Managed Delivery

By default, signed-build install links use account-free **Cloudflare Quick Tunnels** (`*.trycloudflare.com`), which work out of the box without Tailscale or an account.

**Managed delivery** is an optional upgrade for operators who want one stable HTTPS hostname across builds via an enrolled **Cloudflare Named Tunnel**.

## When to use it

- You want signed-build install links to share a stable domain instead of rotating Quick Tunnel URLs.
- You have access to a Swift Sim managed-delivery broker and an enrollment invitation.

Every build still receives its own short-lived random bearer token and independent expiry (default 2 hours), and the managed tunnel points exclusively at the isolated single-build gateway (`127.0.0.1:47219`; Quick Tunnels can use dynamically allocated loopback ports).

## Enroll a Mac

1. Save the enrollment invitation file with owner-only permissions (`chmod 600`). Invitations are single-use and expire after 24 hours.
2. Run setup once with the invitation file:
   ```sh
   swift-sim setup --delivery-enrollment-file /path/to/enrollment.json
   ```
3. Verify your delivery configuration with `swift-sim doctor` or `swift-sim device-delivery-status`.

## Per-build overrides

Even on an enrolled Mac, you can pick the transport per build:

```sh
# Use the enrolled managed tunnel (default when enrolled)
swift-sim build-device --project ... --scheme ... --allow-provisioning-updates

# Force an account-free Quick Tunnel for this build
swift-sim build-device --project ... --scheme ... --allow-provisioning-updates --delivery quick-tunnel

# Use your own existing HTTPS origin (e.g., private Tailscale Serve)
swift-sim build-device --project ... --scheme ... --allow-provisioning-updates --remote-base-url https://...
```

## Temporary tunnel outages

If the managed tunnel is briefly unreachable when a signed build finishes:

- The signed `.ipa` is already saved on your Mac — **you do not need to rebuild**.
- `deliver-change` returns `install-link-pending` with the saved `buildId`.
- Swift Sim retries the install connection automatically and publishes the link once the tunnel recovers.

## Security boundaries

- Enrollment credentials stay local to your Mac (`0600`) and are never printed in CLI output, chat replies, or logs.
- The managed tunnel serves only token-scoped routes for authorized, unexpired builds — install page, `.ipa`, OTA manifest, app icon, scoped status, sanitized logs, links, and single-build install-request/verification endpoints — never pairing, Simulator streams, source code, or private helper APIs.
- Operator broker setup lives under `mac-helper/managed-delivery/` for self-hosted deployments.
