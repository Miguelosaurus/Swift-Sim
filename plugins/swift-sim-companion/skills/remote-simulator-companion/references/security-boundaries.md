# Security boundaries

Read when answering questions about network exposure, credentials, privacy, or Release builds.

- **Debug-only, private-Tailnet live lane:** Live replacement runs only in development-signed Debug builds over the user's private Tailnet. Release, TestFlight, and App Store builds never include or load the live client.
- **No public live port:** Port `8887` stays behind the local helper and private Tailnet. Never expose it via Tailscale Funnel, Cloudflare Quick Tunnel, public DNS, router port-forwarding, or public firewall rules.
- **Isolated device-build gateway:** Signed `.ipa` delivery runs on a separate localhost gateway with a strict single-build token allowlist (Cloudflare Quick Tunnel or managed named tunnel). It never exposes pairing, app-library mutations, Simulator controls, source files, local paths, or Xcode metadata.
- **Data-preserving updates:** Signed fallbacks keep the app's bundle ID, signing team, and compatible entitlements so iOS updates in place without wiping app data.
- **Bearer secrets:** Pairing tokens, short-lived QR invitations (which bootstrap pairing without carrying the durable token), Simulator session tokens, and device-build install links are bearer secrets. Keep them out of public issues, logs, docs, fixtures, snapshots, and benchmarks.
- **Redacted user replies:** Return only opaque user-facing links. Omit local paths, device/Simulator UDIDs, Apple team IDs, ports, Tailnet hostnames, process IDs, and raw logs.
- **Companion isolation:** The iPhone Companion never executes project code. Helper and Simulator routes stay on localhost and private Tailscale Serve.
- **Honest install state:** Report **Install opened** until trusted helper/device verification proves **Installed**.
- **Explicit updates only:** No background updater modifies a running agent's skill; protocol or instruction drift requires an explicit update and reloading/restarting the agent session.
