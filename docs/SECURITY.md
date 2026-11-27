# Security

Swift Sim uses deliberately separate network boundaries: private Tailscale access for simulator control and optional Debug patches, plus a short-lived public gateway for signed iPhone build delivery.

## Trust Boundary

The intended boundary is:

1. The full helper listens only on Mac localhost.
2. Tailscale Serve exposes simulator and pairing routes to authenticated devices in the same Tailnet.
3. Pairing routes require either the durable pairing token or a short-lived, one-time invitation.
4. Session routes require a separate opaque session token.
5. Device delivery starts a separate localhost gateway with a strict token-scoped route allowlist.
6. Cloudflare exposes only the install gateway. Enrolled Macs reuse a named
   tunnel, and unenrolled Macs use a Quick Tunnel.
7. Every build route except health requires a separate opaque build token and expires.
8. The Companion receives build/activity metadata, Simulator media and controls,
   and signed installation handoffs. The optional live SDK receives signed
   patches only in the developer's development-signed Debug app.

The user's project source remains on the Mac. Simulator build products remain on the Mac. Device-build `.ipa` artifacts remain on the Mac and are streamed through Cloudflare's tunnel when iOS downloads them. Cloudflare processes that network transfer, but Swift Sim does not upload source code or persist the IPA in a Swift Sim cloud service.

## Network Exposure

Default helper binding:

```text
127.0.0.1:47217
```

Recommended simulator exposure:

```sh
tailscale serve 47217
```

Do not bind the full helper to `0.0.0.0`, open the port on a router, use Tailscale Funnel, or place simulator routes behind a public reverse proxy.

Default device-build exposure:

```text
127.0.0.1:<ephemeral> -> random-name.trycloudflare.com
```

The gateway accepts health plus token-protected single-build status, logs, page, manifest, and IPA routes. Two narrow token-protected `POST` actions record an install request or ask Apple developer tooling to verify that build. It rejects app-library mutation, pairing, session control, build creation, and build listing routes. The manager stops the gateway and connector when there are no active links. [Managed delivery](MANAGED_DELIVERY.md) reuses the same hostname with independent build capability expiries. [Cloudflare documents Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) as temporary development and testing infrastructure.

The public companion build uses App Transport Security defaults. Simulator sessions connect through private Tailscale HTTPS; device installs use temporary public HTTPS. Plain HTTP remote URLs are intentionally unsupported in public builds.

Remote hot reload is a third, optional path. It uses the live engine's device port 8887 only across the user's private Tailnet. Swift Sim must never expose this port through Tailscale Funnel, Cloudflare Quick Tunnel, public DNS tunneling, router forwarding, or a public firewall rule. The live client and injected dynamic libraries are permitted only in development-signed Debug builds.

## Pairing invitations and tokens

`swift-sim pair --qr` creates a five-minute invitation by default. The optional
`--ttl-minutes` value is limited to 1 through 15 and is accepted only with
`--qr`. The helper stores only a SHA-256 hash of the invitation, binds it to the
current helper installation, and consumes it on the first successful claim.
Retrying that claim with the same client nonce is idempotent; a different nonce
cannot reuse the consumed invitation. The iPhone exchanges the invitation for
the existing durable credential, then verifies `/api/pairing/status` before
saving the Mac.

The invitation endpoint is available only through the private helper/Tailscale
Serve path. It is not part of the public device-build gateway. QR codes and
pairing URLs are credentials: do not share, log, screenshot, or place them in
issues or documentation. If one is exposed, generate a new invitation; do not
treat the QR as a replacement for removing the device from the Tailnet or
rotating a durable pairing token.

Pairing and sessions use different random tokens:

- pairing token: authorizes helper setup inspection, token rotation, and session creation
- session token: authorizes one session's status, media, logs, links, and controls
- device-build token: authorizes one build's status, logs, install manifest, IPA download, and that build's small app-icon thumbnail

Tokens appear in URLs because iOS deep links need to carry the session credential. Treat the entire link as a secret.

Do not put real links in:

- public issues
- pull requests
- screenshots shared publicly
- analytics
- shell history copied into reports
- documentation examples

Pairing tokens rotate when the app relinks through the helper's rotate route.

Session tokens do not currently expire automatically. They remain valid in the stored session record across helper restarts. Stopping a session ends its tracked stream, but V1 does not yet provide a per-session record-deletion route; do not describe Stop as complete token revocation.

App-icon reads use the same exact build scope. A valid build capability can read
only its digest-matched bounded PNG; paired Mac authorization can read it privately
after install-link expiry. Icon requests cannot upload, mutate builds or access
arbitrary files. The phone rejects cross-origin redirects and verifies the digest
before caching or displaying an icon.

Device-build install pages and their delivery tunnel expire after two hours by default. Callers may shorten that window to as little as five minutes. The local IPA file remains on the Mac under `~/.swift-sim/device-builds/` until deleted. A paired companion may ask the private Mac helper to generate a new link for that saved IPA. The public delivery gateway cannot renew links.

A paired companion may also request a build of the current source through the
private helper. The request contains only an opaque app ID and idempotency key.
Local project/workspace paths and build-setting overrides remain in the Mac's
private build store. This mutation is not available through the public delivery
gateway. The helper reuses a successful recipe and refuses the phone-triggered
build if the current bundle identifier or signing team no longer matches it.

If a session or device-build link is exposed, stop the helper, remove the affected record from `~/.swift-sim/sessions.json` or `~/.swift-sim/device-builds.json`, delete the matching artifact directory if needed, then restart the helper and create a fresh link. Rotate pairing separately if the pairing link was exposed. Automatic cleanup and first-class revocation are future hardening work.

## Information Minimization

Public session responses do not return:

- absolute project paths
- Simulator UDIDs
- local ports or URLs
- process IDs
- raw `serve-sim` output
- CoreSimulator device-profile paths

The model-specific framebuffer mask is served through the same authenticated session token.

Public device-build responses do not return:

- archive paths
- IPA paths
- provisioning profile paths
- certificate/keychain details
- absolute source paths
- physical-device UDIDs, serial numbers, or CoreDevice identifiers

Connected-device verification returns only the friendly device name and installed app version/build.

Local state under `~/.swift-sim` contains more detail and must remain private to the Mac user account.

## Device Build Signing

Direct installs use the user's Apple development or ad-hoc signing. Swift Sim does not bypass iOS signing rules:

- only devices included by the provisioning profile can install
- changing bundle identifier installs a different app
- changing team ID or access-group entitlements can break access to existing keychain or app-group data
- Swift Sim does not uninstall first unless explicitly asked

This default update path is what preserves app data.

The Apple account configured in Xcode is only a signing identity. Swift Sim does not use Apple ID cookies, passwords, or Xcode account tokens to authenticate network delivery. The default Quick Tunnel requires no separate account.

## Live Patch Signing

Swift Sim's private engine compiles patches on the Mac and signs them with the development identity used by the running app. iOS library validation still applies: an unrelated or unsigned library is not accepted as a valid patch.

The live SDK is deliberately excluded from Release, TestFlight and App Store
configurations of the app being developed. The Companion itself is distributed
through TestFlight and does not load project patches. Supported implementation
edits, bounded private additions and qualified State additions follow the exact
compiler/native proof contract. Unsupported layout, signatures, packages,
resources, capabilities, entitlements and signing changes require a full signed
build. See [support and recovery limits](ASYNC_HOT_RELOAD.md); classification
alone is not proof that a patch was applied.

The separately installed [optional testing runner](APP_CONTROL.md) can observe
and control phone UI only during an approved, time-limited testing session. It
is not a prerequisite or a background dependency of hot reload, builds or
notifications. Neither Tailscale connectivity nor Xcode developer trust grants
an agent permission to use the phone.

Source files remain on the Mac. The iPhone receives only the compiled patch bytes over the private Tailnet. A live-enabled Debug app should not be shared as a production artifact.

## Universal Links

Universal links require an Associated Domains entitlement for the exact HTTPS hostname serving the AASA file.

A public companion build cannot be entitled for every private `*.ts.net` or random `*.trycloudflare.com` hostname. Device-build links therefore open a token-protected HTTPS handoff page, which immediately offers the signed build to Swift Sim through its registered `swift-sim://` scheme. The page retains a clearly labeled direct-install fallback when the companion is unavailable. The opaque build token is checked again for every metadata, manifest, and IPA request, so switching apps does not weaken authorization.

## Dependency Boundary

V1 wraps the installed `serve-sim` package instead of copying its implementation. The adapter discovers supported CLI behavior and scopes lifecycle operations to one Simulator UDID.

The optional live runtime pins a thin Swift Sim fork of InjectionNext through Swift Package Manager. The fork's `main` mirrors upstream; engine-only changes live on `swift-sim-engine` so upstream security and compatibility fixes remain mergeable. The downloaded headless app is pinned by version and SHA-256, verified with `codesign`, and includes the upstream MIT license. Updating either revision or binary requires source review, checksum rotation, physical-device proof, and both Swift and Node regression tests.

Never run an unscoped `serve-sim --kill` from Swift Sim automation. It can terminate unrelated simulator mirrors.

## Recommended Operational Practices

- Keep macOS, Xcode, Node.js, Tailscale, Wrangler/Cloudflared, and `serve-sim` current.
- Keep the Mac locked when unattended.
- Restrict Tailnet membership and remove lost devices promptly.
- Rotate pairing after a phone is replaced or a link is exposed.
- Stop old streams, and remove exposed session records as described above.
- Delete old device-build artifacts from `~/.swift-sim/device-builds/` when they are no longer needed.
- Stop an active public delivery tunnel with `swift-sim device-delivery-stop` when a link should end early.
- Review `~/.swift-sim/helper.log` before sharing it because logs may contain local metadata.
- Keep the repository free of personal signing IDs, device UDIDs, hostnames, and real tokens.

## Reporting A Security Issue

Use GitHub's [private vulnerability reporting](https://github.com/Miguelosaurus/Swift-Sim/security/advisories/new) for security-sensitive reports. Do not open a public issue containing a live pairing link, session link, Tailnet hostname, or helper log. Redact credentials and local machine details from all reports.
