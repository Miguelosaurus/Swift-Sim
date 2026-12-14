# Agent Workflows

Swift Sim installs one shared skill into **Codex**, **Cursor**, **Claude Code**, and **OpenCode** so every supported agent follows the same delivery, safety, and recovery rules.

## Starting a phone-testing thread

You only need to ask once per thread:

> *"Build and test this app on my iPhone with Swift Sim."*

After that, the agent treats phone delivery as active for that project in the current thread:

- After each completed logical change, it runs `swift-sim deliver-change` once automatically.
- It never asks you to choose between hot reload and a signed rebuild — Swift Sim classifies the edit and routes it.
- It pauses delivery automatically if you say *"code only"*, *"don't use my phone"*, or switch to another project.
- Unrelated coding threads run zero `swift-sim` commands.

## How a change reaches your iPhone

```text
Completed edit ──► `swift-sim deliver-change`
                     ├── Compatible Debug Swift edit ──► Live hot reload (or queued until you reopen the app)
                     └── Structural / resource change ─► Signed .ipa build:
                                                           1. Native Xcode install (if reachable over Wi-Fi/USB)
                                                           2. Foreground install prompt (if integrated Debug app)
                                                           3. Temporary HTTPS install link (fallback / `--install link`)
```

### What you'll see in chat

- **Live update applied:** `Updated live on your iPhone — no install needed.`
- **Queued while you're away:** The agent tells you the edit is queued and will apply automatically when you return to the app. It will not rebuild just because your phone was locked, backgrounded, or offline.
- **Full build needed:** `This change needs a new build.` followed by the reason (for example, a stored property or resource change) and either automatic install confirmation, a prompt reminder, or an **Open in Swift Sim to Install** link.

## Debugging and testing from your agent

When you ask your agent to inspect or test your running Debug app, it can pull context directly without asking you to take screenshots:

- **Inspect the current screen:** screenshots, element trees, runtime status, and saved developer-menu reports (`swift-sim app-context`). See [Developer Menu & App Context](DEVELOPER_MENU.md).
- **In-app checks:** switch light/dark mode, Dynamic Type size, RTL layout, refresh the screen, or send in-app taps/scrolls/text (`swift-sim app-tools`).
- **Full UI testing & frame timing:** opt-in, time-limited phone control approved via Face ID/passcode on your iPhone (`swift-sim app-control`). See [App Testing](APP_CONTROL.md).
- **Live Simulator preview:** only when you explicitly ask for a Simulator preview (`swift-sim start-session`).

## Recovery and keeping integrations in sync

- If a delivery stalls due to a stopped Mac helper or live engine, the agent runs scoped recovery (`swift-sim recover-delivery --request <id>`, or `--project`/`--workspace` and `--scheme`) once rather than blindly restarting services or resubmitting edits.
- If an error appears on your phone, tap **Details → Copy details** and paste it into chat — the report redacts secrets and includes the exact build or request ID.
- All four agent hosts read the single shared skill in `plugins/swift-sim-companion/skills/remote-simulator-companion/`. Run `swift-sim update` (or `swift-sim setup` from a source checkout) to refresh integrations, and start a new agent session when packaged instructions or the protocol version change.
