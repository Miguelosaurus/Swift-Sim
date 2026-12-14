---
name: remote-simulator-companion
description: Deliver Swift edits and signed iOS builds to a remote iPhone, inspect or test a Debug iPhone app, configure or troubleshoot Swift Sim, or open a live Simulator preview. Use when testing an iOS app on iPhone, hot reloading Swift changes, building an IPA for device install, reading Debug screenshots/elements/reports, running iPhone UI tests, or starting a Swift Sim session.
---

# Swift Sim

Swift Sim delivers local Mac edits to a real iPhone through three lanes:

1. **Phone edit loop** — deliver each completed logical change with `swift-sim deliver-change`. Swift Sim classifies the change and routes it automatically; never ask the user to choose between hot reload and a full build.
2. **Signed device build** — compile, sign, and deliver an `.ipa` when a change cannot hot reload safely.
3. **Simulator preview** — stream a Mac-hosted Simulator to the iPhone only when the user asks for a preview.

## Thread binding

- Once the user asks to test an app on their iPhone, deliver every completed logical change for that same app in this thread automatically without asking again.
- Carry the phone-testing preference and exact project/scheme through thread handoffs.
- Pause automatic delivery when the user says "code only" or "don't use my phone", switches to a different project/target, or when the target app/scheme is ambiguous.
- Never turn thread binding into a global preference, background testing session, or file watcher. Run zero `swift-sim` commands in unrelated chats, and deliver once per completed logical change rather than on every file save.

## Fast phone-edit contract

After each completed logical change, run one command directly — skip `doctor`, `live-status`, `classify-change`, screenshots, and UI inspection on the normal warm path:

```sh
swift-sim deliver-change \
  --after "<current.swift>" \
  --project "<App.xcodeproj>" \
  --scheme "<App>" \
  --allow-provisioning-updates
```

- Use `--workspace` for `.xcworkspace` projects, repeat `--after` for multi-file edits, and preserve project `--build-setting KEY=VALUE` flags.
- Pass matching `--before <snapshot>` files only when Swift Sim asks for them (explicit `--before` flags pair with `--after` in order).
- Pass `--live-only` when rebuilds are forbidden or when qualifying hot reload; it never starts a build.
- Pass `--install link` when the user explicitly wants an install link instead of automatic native/foreground delivery.
- Pass `--verbose-json` only for explicit diagnostics.

### Handle the outcome

Every outcome has one exact response and completion criterion:

| Outcome | What it means | Agent action |
| --- | --- | --- |
| `hot-reloaded` | Native receipt proved apply, refresh, and advancing revision. | Reply: `Updated live on your iPhone — no install needed.` |
| `queued` | Live edit is pending (`normalWaiting`, `guidanceCode`, `state`, and `message` are authoritative). | On `normalWaiting: true` (`PREPARING_UPDATE` / `OPEN_TARGET_APP`), report the returned message and let the edit apply when the user returns (any screen). On `normalWaiting: false`, follow `guidanceCode` (`ENABLE_PHONE_TAILSCALE`, `WAIT_FOR_APPLICATION`, `WAIT_FOR_REFRESH`, or run `recover-delivery --request <id>` once for `CHECK_MAC` / `CHECK_MATCHING_BUILD`). Never claim done, replay, poll in a tight loop, or start a speculative build. Check once with `live-delivery-status --request <id>`; cancel pre-apply with `live-delivery-cancel --request <id>`. |
| `installed` | Native Xcode install confirmed requested version/build inventory. | Report the returned message (plus any `rebuildReason` or hot-reload-disabled fallback notice). |
| `install-queued` | Foreground install prompt is waiting for the matching Debug app. | Tell the user to unlock their iPhone and return to the app to confirm the install prompt (include any `rebuildReason` or fallback notice). |
| `install-prompt-requested` | iOS accepted the install prompt handoff (not yet installed). | Tell the user to confirm Install on their iPhone (and Download if asked on cellular), then reopen the app (include any `rebuildReason` or fallback notice). |
| `install-unconfirmed` | Install handoff status is uncertain. | Report the uncertainty (plus any `rebuildReason` or fallback notice) and check status via `build-delivery-status`; do not repeat delivery or switch routes. |
| `install-link-ready` | Change required a full signed build with an install link. | Reply: `This change needs a new build.` Include any returned `rebuildReason` (distinguish storage/signature boundaries from live-compiler limits) or fallback notice, and return the link labeled **Open in Swift Sim to Install**. |
| `install-link-pending` | Signed build is saved; managed install tunnel is temporarily unavailable. | Report that the build is saved and Swift Sim will retry its install connection — do not rebuild. |
| `no-change` | Source matches the baseline. | Omit delivery reporting. |
| `needs-user-action` | Actionable blocker (signing, drift, `--live-only` rebuild needed, etc.). | Explain only the returned action and follow its typed recovery code. |
| `failed` | Delivery failed or its native effect is unconfirmed (`QUEUE_APPLY_UNCONFIRMED` / `uncertain`). | Report the returned failure or uncertainty without claiming delivery. Preserve uncertain attempts — inspect via `live-delivery-status` or `recover-delivery --request <id>` instead of replaying or speculatively rebuilding. |

If any response includes `previousFailure` (an earlier queued edit failed), surface it and act on its `code`.

## Safety and lane boundaries

- **Honest completion proof:** Report hot reload only after a verified native receipt (`applied`, `refreshed`, increased revision). Report **Install opened** until helper/device verification proves **Installed**. Notifications, taps, and screenshots are never proof of apply or install.
- **Same-iPhone waiting:** Requests sent from a mobile agent app background the target app. Submit once, report `normalWaiting`/`guidanceCode`, and wait for the user to return — reconnection has no fixed deadline and needs no specific screen.
- **Private and Debug-only live lane:** Live replacement runs only in Debug builds over the private Tailnet. Keep live loading out of Release, TestFlight, and App Store builds, and keep port `8887` off public tunnels, Funnel, DNS, or router forwards. Signed device builds work without Tailscale.
- **Preserve app identity and data:** Keep bundle identifier, signing team, and compatible entitlements across signed updates. Update in place; only pass `--replace-app-data` or uninstall when the user explicitly requests a clean install.
- **Redact internals and secrets:** Return only opaque user-facing links (**Open in Swift Sim to Install**, **Pair Swift Sim Companion**, **Open Simulator in Companion App**). Keep bearer tokens, local paths, device/Simulator UDIDs, signing identities/team IDs, Tailnet hostnames, ports, archives, and raw logs out of replies.
- **Typed recovery over blind restarts:** On `normalWaiting: false` with `CHECK_MAC` or `CHECK_MATCHING_BUILD`, run `swift-sim recover-delivery --request <id>` once (see [recovery](references/recovery.md)). On readiness errors, follow the typed error — a timeout or refused connection does not mean setup is missing. Reload the integration or start a new agent session only after packaged instructions or the version contract actually change.

## References

Read only the reference that matches the current branch:

| When you need to... | Read |
| --- | --- |
| Route signed builds automatically (native Xcode, foreground prompt, link), check shared status, or pick a target iPhone | [references/automatic-delivery.md](references/automatic-delivery.md) |
| Integrate `SwiftSimLive` for the first time, prove live hot reload, check supported Swift edits / `@State` / cross-file manifests, or revoke desired state | [references/live-project-integration.md](references/live-project-integration.md) |
| Build or resume a signed `.ipa`, verify installs, manage Companion **New build**, or use managed Cloudflare delivery | [references/signed-device-builds.md](references/signed-device-builds.md) |
| Queue, inspect, or cancel a direct foreground install prompt on an integrated Debug app | [references/foreground-installs.md](references/foreground-installs.md) |
| Pull on-demand Debug screenshots, element trees, or saved developer-menu reports, or drive in-app tools (appearance, text size, RTL, tap/scroll/type) | [references/developer-menu.md](references/developer-menu.md) |
| Run opt-in full-UI iPhone testing (**Test with agent**), queue requests, or measure scroll frame timing | [references/app-control.md](references/app-control.md) |
| Recover a blocked delivery, offline helper/engine, or fenced receipt without resubmitting source | [references/recovery.md](references/recovery.md) |
| Run first-time Mac setup, resolve version drift, enroll managed delivery, or configure optional APNs push | [references/setup-and-updates.md](references/setup-and-updates.md) |
| Pair an iPhone with the Mac helper (link or QR) or format Simulator session links | [references/pairing.md](references/pairing.md) |
| Record, export, or qualify ordinary Xcode Build/Run history | [references/xcode-builds.md](references/xcode-builds.md) |
| Start or reuse an explicitly requested live Mac Simulator preview | [references/simulator-preview.md](references/simulator-preview.md) |
| Diagnose a failure or a report pasted from **Details → Copy details** | [references/troubleshooting.md](references/troubleshooting.md) |
| Answer security, network exposure, token, privacy, or Release exclusion questions | [references/security-boundaries.md](references/security-boundaries.md) |

Shared across Codex, Cursor, Claude Code, or OpenCode.
