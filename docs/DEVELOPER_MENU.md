# Developer Menu & App Context

When `SwiftSimLive` is integrated in a Debug build, you get an in-app developer menu on your iPhone and on-demand inspection/input tools for your coding agent.

## In-app Debug developer menu

Shake your iPhone (or use your configured trigger) inside a running Debug app to open the Swift Sim menu:

- **Status & connection:** See whether hot reload is connected to your Mac, the current revision, and the last update time.
- **Refresh screen:** Recreate the SwiftUI root view intentionally when you want to reset transient screen state.
- **Appearance & accessibility overrides:** Toggle Light/Dark mode, Dynamic Type text size (iOS 17+), and Left-to-Right / Right-to-Left layout direction (iOS 17+) without changing iPhone Settings.
- **Inspect view & save report:** Pick a view on screen, add a quick note, and save a report to your Mac so your agent can read it even after you switch away from the app.

The developer menu is compiled out of Release, TestFlight, and App Store builds.

## Pulling app context from your coding agent

Your agent can inspect your running Debug app directly — no manual screenshots required:

```sh
swift-sim app-context                 # runtime status and connection state
swift-sim app-context --elements      # visible controls, labels, states, and frames
swift-sim app-context --screenshot    # local JPEG screenshot of the foreground app
swift-sim app-context --report latest # latest report saved from the phone's developer menu
```

Pass `--project`/`--workspace` and `--scheme` if running outside the project directory.

- **Live capture (`--screenshot`, `--elements`):** Requires the matching Debug app in the foreground on your iPhone. Text-field values are omitted for privacy.
- **Saved reports (`--report latest`):** Readable anytime — even when the app is backgrounded or offline — and clearly marked as historical data rather than the live screen.

## Driving in-app tools from your agent

For quick layout checks or reproducing a bug inside the running Debug app (no separate UI-testing runner required):

```sh
# Environment overrides (restore app-default when done)
swift-sim app-tools --appearance dark|light|app-default
swift-sim app-tools --text-size app-default|xs|s|m|l|xl|xxl|xxxl|ax1..ax5
swift-sim app-tools --layout-direction app-default|ltr|rtl
swift-sim app-tools --refresh-screen

# In-app gestures & text input (foreground Debug app)
swift-sim app-tools --tap e7                # element ID from app-context --elements, or x,y
swift-sim app-tools --tap-label "Save"      # unique label match
swift-sim app-tools --long-press e7
swift-sim app-tools --scroll down           # down|up|left|right
swift-sim app-tools --swipe x1,y1,x2,y2
swift-sim app-tools --type "hello"          # into the currently focused field (max 512 chars)
```

### Limits

- In-app input is synthesized inside your Debug app process: it cannot tap iOS system alerts, the iOS keyboard's own keys, other apps, or the Home Screen.
- Element IDs expire after 60 seconds or when the screen updates, preventing stale taps.
- For full system-level UI tests across launches or scroll frame-timing capture, use [App Testing](APP_CONTROL.md).
