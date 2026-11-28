# Managed Cloudflare install delivery

An enrolled Mac uses one named Cloudflare Tunnel and one stable hostname for
all new install links. Swift Sim provisions the tunnel on the first delivery and
keeps the connector up while links are active. Each build's authorization and
expiry remain independent. If the route is temporarily unavailable, Swift Sim
saves the signed build and retries link delivery without invoking Xcode again.

The named tunnel points to the Mac's install-only gateway at
`127.0.0.1:47219`. The IPA stays on the Mac. The gateway still checks the
build capability for each install request. Serve pairing, simulator control,
and the live engine over their existing private routes.

## Operator setup

1. Reserve a Cloudflare account and a domain for install delivery. Use a domain
   where the generated `install-<opaque-id>.<domain>` hostnames have HTTPS
   coverage. Scope the service's Cloudflare token to tunnel management and DNS
   access for that account and zone.
2. Run one broker process for a private persistent state directory using Node
   24. Set these values in the deployment environment.

   | Setting | Value |
   | --- | --- |
   | `SWIFT_SIM_BROKER_STATE` | Private persistent directory for the enrollment database |
   | `SWIFT_SIM_BROKER_ORIGIN` | The broker's public HTTPS origin |
   | `SWIFT_SIM_BROKER_ADMIN_TOKEN` | An independent random 32-byte credential encoded as unpadded base64url |
   | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare tunnel account ID |
   | `CLOUDFLARE_ZONE_ID` | Cloudflare DNS zone ID |
   | `CLOUDFLARE_API_TOKEN` | Server-side API credential for the account and zone |
   | `SWIFT_SIM_INSTALL_DOMAIN` | Suffix for stable install hostnames |
   | `SWIFT_SIM_BROKER_CAPACITY` | Maximum reserved or provisioned tunnels, default 900 |
   | `SWIFT_SIM_BROKER_PORT` | Loopback port, default 47319 |

   Start `node dist/mac-helper/managed-delivery/server.js` behind HTTPS and
   forward `POST /v1/tunnel`. Limit access to `/admin/*` to operators. Avoid
   logging enrollment bodies, credentials, and install URL query strings.
3. Send an admin-authenticated `POST /admin/enrollments` to generate one
   enrollment file. Deliver the JSON response to the specific Mac over an
   authenticated channel with file permissions `0600`. The invitation
   expires in 24 hours and binds to the first Mac that presents it.
4. Import the file once during Swift Sim setup.

   ```sh
   swift-sim setup --delivery-enrollment-file /path/to/enrollment.json
   ```

The Mac needs no Cloudflare account or DNS credentials. The enrollment broker
stores a hash of its installation credential, the opaque installation identity,
and its tunnel allocation. The Mac stores only its own enrollment and
connector credential in a private local file.
If the first invitation expires before enrollment completes, run setup again
with a fresh invitation from the same broker. Swift Sim keeps the Mac's
installation credential so an interrupted enrollment can be resumed.

`GET /admin/status` reports allocation use and capacity. An allocation
reserves capacity before the broker makes Cloudflare requests. The broker
checks stale allocations periodically and retires tunnels with more than 30
days of inactivity once Cloudflare reports that they are disconnected.
Subsequent delivery can recreate the allocation at the same hostname.
An explicit `swift-sim device-delivery-stop` pauses background recovery on
that Mac until the next build or link renewal requests managed delivery.

## Rollout check

Enroll one test Mac. Produce two build links and confirm both resolve through
the same hostname with independent expiry and credentials. Check that pairing
and app-library routes are unavailable on that hostname. Disconnect and
reconnect the connector during an active link, then open the same link and
complete an iPhone install. An unenrolled Mac uses the existing Quick Tunnel
flow. Enrolled Macs can request it explicitly with `--delivery quick-tunnel`;
`--remote-base-url` remains available for a user-configured HTTPS origin.
