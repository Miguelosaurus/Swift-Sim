# Simulator preview

Read only when the user explicitly asks for a live Mac-hosted iOS Simulator preview.

## Steps

1. Verify the private Tailscale route:
   ```sh
   swift-sim setup-status
   ```
   Require `ok: true` and note `suggestedRemoteBaseUrl`.
2. Build and launch one exact Simulator on the Mac.
3. Start or reuse a session bound to that Simulator's UDID:
   ```sh
   swift-sim start-session \
     --project "<absolute-project-or-workspace-path>" \
     --scheme "<scheme>" \
     --simulator "<simulator-udid>" \
     --remote-base-url "<tailscale-serve-url>" \
     --transport auto
   ```
4. Verify the app locally before handing off (in Codex, check `codex.localPreviewUrl` in the in-app browser; in other hosts, use local preview tools).
5. Return the opaque universal link labeled **Open Simulator in Companion App** (with `swift-sim://session/...` as browser fallback).

## Guardrails

- Keep Simulator access private to Tailscale Serve — never use Tailscale Funnel or an unscoped `serve-sim --kill`.
- `native-companion` is preferred; `serve-sim` is compatibility fallback.
- The iPhone Companion only streams and controls the Mac Simulator — it never executes project code.
- Keep local paths, ports, Simulator UDIDs, process IDs, and unredacted tokens out of replies.
