# App Testing

App Testing is an **opt-in, time-limited** way to let your coding agent see the screen and exercise your app's UI on a real iPhone — including multi-launch flows, system-level touch input, and scroll frame-timing checks.

Ordinary coding, hot reload, and signed builds never require App Testing.

## One-time setup

App Testing uses a separately signed testing runner on your iPhone — either **Swift Sim App Testing** (recommended: adds 5-minute idle auto-stop, hard time limits, and adjustable notification-approval sessions) or stock **iCTRL 1.98.16** (manual sessions only).

Prerequisites: Mac and iPhone connected to your private Tailscale network, normal Apple developer support, and an initial USB or trusted Xcode Wi-Fi connection (with a mounted developer image on your iPhone).

1. **Install the runner** (ask your agent, or run):
   ```sh
   swift-sim app-control setup \
     --device "<paired-device-id>" \
     --team-id "<development-team-id>"
   ```
   Pass `--bundle-id <existing-runner-id>` if adopting an existing runner so its identity and pairing are preserved.
2. **Launch and enable Remote Access on your iPhone:** Open the testing runner once on your iPhone and allow Remote Access when prompted.
3. **Pair your Mac over your private Tailnet:**
   ```sh
   swift-sim app-control pair --host "<phone-tailnet-ip>"
   ```
   Approve the named-client prompt on your iPhone, then confirm authenticated reachability:
   ```sh
   swift-sim app-control check
   ```

Swift Sim never installs or upgrades the testing runner, fetches untrusted runner updates, changes developer images, or expands phone permissions during ordinary delivery.

Use `1.98.16-swiftsim.4` or later for cold notification approval. Older runners can leave the foreground while iOS is still asking to enable UI Automation. Use the existing runner bundle ID when updating so the saved pairing is preserved.

## Approving a test on your iPhone

### Notification approval (bounded Swift Sim App Testing runner)

Requires the bounded **Swift Sim App Testing** runner, a completed `app-control pair` profile, and an active notification registration on your paired iPhone:

1. Your agent runs `swift-sim app-control request --app <bundle-id>`.
2. You receive a testing request in **Swift Sim Companion** (or tap **Allow Testing** directly from the push notification).
3. Choose a hard time limit: **5, 10, 30, or 60 minutes** (Swift Sim remembers your preference for notification actions).
4. Tap **Allow testing**:
   - When the testing app is already prepared, confirmation happens inside Swift Sim with Face ID, Touch ID, or your iPhone passcode.
   - On a cold start, Swift Sim opens the testing app to prepare UI Automation. If iOS asks for its system passcode, complete that prompt in the testing app. Swift Sim then confirms the agent’s request when it returns. If iOS leaves the testing app in front, open Swift Sim again after preparation.
5. Tap **Stop testing** in Swift Sim (or **Stop Server** in the testing app's notification) anytime to end control immediately.

If the connection drops while you approve or stop testing, Swift Sim checks that same request on the paired Mac. It only shows success when the Mac confirms the change. If the result is still uncertain, tap **Retry** to check the approval, or use **Stop Server** on the iPhone to stop testing. A short retry for the same app, request and duration can reuse your recent authentication.

### Manual session (stock iCTRL or without notification approval)

Start the testing runner on your iPhone, verify pairing and reachability (`swift-sim app-control status` and `swift-sim app-control check`), and let your agent open a session directly (`swift-sim app-control open --app <bundle-id>`). Stock iCTRL does not support the adjustable notification-approval flow.

### Queuing behind an active test

Only one test can control your iPhone at a time. If another session is active, an agent can pass `--queue` to reserve the next slot once the current session closes cleanly.

## What your agent can do during an approved session

- **Inspect the UI:** read native accessibility elements (`screen`) and take screenshots (`screenshot`) when checking layout or unlabeled controls.
- **Interact:** tap by label/type or coordinates, scroll, and type text (`tap`, `scroll`, `type`).
- **Measure scroll frame timing:** record main-run-loop display-link frame timings (`record --frame-times`, 1–8 seconds) for a foreground Debug app connected over the same Tailnet.
- **Close cleanly:** agents always run `swift-sim app-control close` when finished (and after errors or lease expiry) so the runner shuts down immediately.

## Safety and limits

- **Hard lease & idle stop:** On the bounded Swift Sim runner, `1.98.16-swiftsim.2+` enforces your chosen hard time limit (up to 1 hour) and adjustable notification-approval flow, and `1.98.16-swiftsim.3+` adds 5-minute idle auto-stop. Reconnecting never extends the lease. Stock `iCTRL 1.98.16` supports manual sessions only (without adjustable notification approval or automatic phone-side stop).
- **Private Tailnet only:** Testing commands run exclusively over your private Tailscale network — never over public tunnels.
- **Reboots & cellular:** Starting an already-prepared testing app over cellular works; after an iPhone reboot, reconnect to your Mac's Wi-Fi or USB once so iOS can remount its developer image.
- **Never taps iOS install prompts:** Agents never use App Testing to approve iOS app installations or system permission alerts.
