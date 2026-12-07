# Agent Workflows

Swift Sim works with an agent that already runs on the user's Mac. It does not create another coding agent.

The agent edits the local project. Swift Sim provides the build, delivery, update routing, and optional Simulator workflow.

## Shared Contract

All supported agents use the same source instructions:

```text
plugins/swift-sim-companion/skills/remote-simulator-companion/SKILL.md
```

`swift-sim setup` installs the correct integration for each detected host. `swift-sim doctor --json` reports integration status under `deviceInstalls.agents`.

The normal rules are:

- Do not run Swift Sim for an ordinary coding task.
- Use Swift Sim when the user requests iPhone delivery, remote hot reload, or Simulator preview.
- Keep the agent session on the Mac that contains Xcode and the project.
- Run `swift-sim deliver-change` one time after a completed phone-loop edit.
- Compatible edits queue for the matching Debug app; only structural edits select a signed build. Use `--live-only` for explicit hot reload requests/tests.
- Do not claim a live update without applied, refresh, and revision proof.
- Report **Install opened** until helper and device verification proves **Installed**.
- Do not expose paths, device identifiers, signing identities, private hostnames, ports, or tokens.

## Installation And Version Updates

For an active phone-debugging task, use `swift-sim app-context` from the app
project. Add `--elements` for exposed controls/layout, `--screenshot` when visual evidence is needed, or `--report latest`
when the user saved a developer-menu report. The agent retrieves scoped context
without copied IDs or manual image uploads. Nothing is inserted into other chats.
See [Developer tools](DEVELOPER_MENU.md). Do not add these calls before ordinary
warm deliveries or run them for unrelated coding work.

Agent integrations are packaged copies. They do not update inside a running agent session.

Run:

```sh
swift-sim update
```

Reload the integration or start a new agent session after its packaged
instructions or version contract change. A same-version helper restart or
read-only diagnosis does not require discarding the current session.

If `swift-sim doctor --json` reports version drift, update before using remote hot reload. The CLI, helper, and skill must use one contract.

Follow typed readiness failures: a bounded timeout, connection refusal, HTTP
failure, or invalid health response does not establish missing setup. Do not
repeat setup and restart the agent for every readiness failure.

## Supported Agents

### Codex

Setup registers the bundled marketplace and installs `swift-sim-companion@swift-sim`.

Continue the same Mac-hosted task from the ChatGPT or Codex mobile app. Xcode and Swift Sim remain on the Mac.

For Simulator work, Codex can use its Xcode and local preview tools before it returns the phone link.

### Cursor

Setup copies the packaged skill to:

```text
~/.cursor/skills/remote-simulator-companion/
```

Use Cursor Remote Control to continue the local Mac agent. Do not move the build to a cloud agent.

### Claude Code

Setup registers the bundled marketplace and installs `swift-sim-companion@swift-sim`.

Start a local remote-control session:

```sh
claude remote-control
```

You can also run `claude --remote-control`. Continue the session from the **Code** tab in the Claude mobile app.

### OpenCode

Setup copies the shared skill to:

```text
~/.config/opencode/skills/remote-simulator-companion/SKILL.md
```

OpenCode loads the skill on demand. Swift Sim stores a version marker so `doctor` can report drift.

## Build An App To iPhone

The user can ask:

```text
Build this app to my iPhone with Swift Sim
```

The normal command is:

```sh
swift-sim build-device \
  --project "<absolute project path>" \
  --scheme "<scheme>" \
  --allow-provisioning-updates
```

Use `--workspace` for an `.xcworkspace` project.

Pass `--notify-install` when the recipient needs to open Swift Sim to install.
Leave it off when you intend to install from the Mac with `deliver-build`. The
paired Companion can still list the ready build. Automatic delivery sends the
install alert if it hands off to a Swift Sim install link.

Before handoff, check the returned build state, app identity, signing compatibility, delivery mode, and HTTPS link. Then provide the link as **Open in Swift Sim to Install**.

Do not uninstall an existing app. Matching bundle identifier, team, and compatible entitlements preserve its app container.

When a project needs explicit Xcode settings, repeat `--build-setting`:

```sh
swift-sim build-device \
  --project "<absolute project path>" \
  --scheme "<scheme>" \
  --build-setting "PRODUCT_BUNDLE_IDENTIFIER=com.example.preview" \
  --build-setting "CURRENT_PROJECT_VERSION=42"
```

Use uppercase Xcode setting names. Quote the complete `KEY=VALUE` argument.

## Deliver A Completed Phone-Loop Edit

After one logical Swift edit, run:

```sh
swift-sim deliver-change \
  --before "<previous.swift>" \
  --after "<current.swift>" \
  --project "<App.xcodeproj>" \
  --scheme "<App>" \
  --allow-provisioning-updates
```

For a multi-file edit, repeat matching `--before` and `--after` arguments in the same order.

The command owns:

- change classification
- warm live readiness
- durable snapshots and bounded reconnect recovery
- current-request runtime proof
- signed builds only for structural edits when live-only mode is absent

Interpret the terminal outcome:

| Outcome | Agent response |
| --- | --- |
| `hot-reloaded` | Report the matching refreshed request/revision; no install is required. |
| `queued` | Report pending state. The helper continues when the matching Debug app can run; no manual delivery retry or specific screen is required. |
| `install-link-ready` | Say that the change needs a new signed build. Provide **Open in Swift Sim to Install**. |
| `no-change` | Do not report a delivery result. |
| `needs-user-action` | Explain only the returned action. |
| `failed` | Report the returned failure without claiming delivery. |

When present, explain the returned `rebuildReason` alongside a signed-build
handoff. It identifies the relevant file/member and distinguishes installed
storage/signature changes from currently unsupported live compiler forms. Do
not call an unsupported helper/import edit universally impossible, and never
apply the supported part of an unsupported multi-file operation.

Do not run `doctor`, `live-status`, screenshots, UI analysis, or a second classification command before a normal warm delivery.

For the first phone edit, complete [live bootstrap](SETUP.md#prepare-signing-and-the-first-app)
first: package/root integration, setup, private live session, signed Debug
install, cold launch, app connection, and one reversible visible edit with
current-request apply/refresh/increasing-revision proof without reinstalling.
This initial diagnosis is distinct from the cheap warm path. Setup readiness
and engine connection alone are not successful hot reload.

A compiled patch or loaded dynamic library is not proof. A live success requires the correlated applied replacement, refresh acknowledgement, and new root revision.

Structural, mixed and non-Swift edits require a signed build unless `--live-only` forbids it. Compatible edits remain queued/failed if preparation or proof is unavailable; they do not silently start a build. Partial application is not success.

Delivery schema 2 and matching engine/SDK/helper capabilities are required for
[asynchronous delivery](ASYNC_HOT_RELOAD.md). A local candidate is distinct from
a published release; an old installation returns an explicit update requirement.

See [Hot Reload Evidence](evidence/README.md) for tested mechanism boundaries.

## Pair A Mac

Run:

```sh
swift-sim setup-status
```

Continue only when the report contains `ok: true`.

Use `swift-sim pair --qr` for the interactive QR flow. Use `swift-sim pair` for machine-readable links.

QR invitations are short-lived and one-time. The companion must verify the helper before it saves the durable pairing credential.

## Open A Live Simulator Preview

Use this lane only when the user asks for Simulator preview.

1. Check `swift-sim setup-status`.
2. Build and launch one exact Simulator.
3. Verify the local app with available host tools.
4. Start Swift Sim with the same Simulator UDID.
5. Return **Open Simulator in Companion App**.

Do not expose the Simulator UDID, local path, port, process ID, or token.

## Release Synchronization

One tagged Homebrew release contains the CLI, helper, shared skill, native plugin manifests, and OpenCode installer.

Setup installs these components from that package. This keeps agent behavior aligned with the helper protocol.

See [Development](DEVELOPMENT.md) for release validation and [Security](SECURITY.md) for transport boundaries.


## Automatic delivery in phone-testing threads

After the user establishes phone testing for an app, deliver subsequent completed
changes for that same app without asking again. Keep the target and preference
in the thread handoff. Explicit code-only/no-phone instructions override it;
unrelated conversations and other projects do not inherit it.

`deliver-change` retains its live queue for compatible changes. Its default signed
fallback uses Debug and calls the installation router. A unique available paired
Xcode device gets native install and a best-effort launch. If the developer
connection is unavailable before submission, an integrated app receives a queued
foreground prompt. An uncertain native submission never falls through to OTA.
`--install link` preserves explicit link-only delivery. Existing saved builds use
`deliver-build --build-id <id> --project <project> --scheme <scheme>`.

Build delivery returns one saved build ID in `delivery.requestId`; inspect it
with `build-delivery-status --build-id <id> --project <project> --scheme <scheme>`.
`installed` records version/build evidence, `install-queued` waits for the app,
`install-prompt-requested` awaits iOS confirmation, and `install-unconfirmed`
requires reconciliation without retrying. Live operations retain their own
existing status command. See [automatic delivery](../plugins/swift-sim-companion/skills/remote-simulator-companion/references/automatic-delivery.md).


### Read the same delivery status as the phone

After a delivery, use this only when progress or recovery needs inspection:

```sh
swift-sim delivery-status --project /path/App.xcodeproj --scheme App
```

Use `--workspace` for a workspace, or `--app-id` for an existing registered app.
The command reads the paired helper's existing activity feed once. It returns
its shared `status` with `code`, `message`, `nextAction` and
`completionVerified`, also shown on the app's page. It never builds, opens an
installer, starts App Testing or retries a request. A missing, unreachable or
older helper cannot establish that nothing is pending. Inspect uncertainty
before retrying. Continue using `deliver-change` once per logical phone edit;
this status read is not a new preflight.


### Recover a blocked delivery

Use `swift-sim recover-delivery --request <id>` after a Mac-side fault. It can
restore the owned helper or a verified stopped live session while retaining
the same request and snapshots. The command returns one next action and never
submits, compiles, installs or applies an edit itself. A healthy/backgrounded
phone is normal waiting. Unknown receipts are preserved, and busy work defers
restarts. See the packaged [recovery workflow](../plugins/swift-sim-companion/skills/remote-simulator-companion/references/recovery.md).
