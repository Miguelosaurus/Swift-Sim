# Notifications

Swift Sim keeps you updated about builds, live edits, installs, and testing requests in two layers: the **in-app Activity inbox** (always available when paired) and optional **iOS background push alerts**.

## Activity inbox

Every paired Mac feeds a chronological **Activity** view inside **Swift Sim Companion**:

- **Live updates:** applied edits, queued edits waiting for your Debug app, and actionable failures.
- **Signed builds:** build progress, ready-to-install updates, foreground install prompts, and verified installs.
- **App Testing:** pending approval requests with direct **Allow Testing** actions.

The Activity inbox works over your private Tailnet without any push credentials.

## Alert settings on your iPhone

Open **Swift Sim → Notifications** (or **iPhone Settings → Notifications → Swift Sim**) to make sure timely build and testing alerts aren't delayed:

- Enable **Allow Notifications** and **Immediate Delivery** (Scheduled Summary can delay build-ready and testing alerts).
- Enable **Banners** if you want alerts to appear while using another app.
- Focus modes, Low Power Mode, and iOS background scheduling can still hold alerts until iOS chooses to show them.

## Optional Apple Push Notifications (APNs)

For background push alerts on a self-built Companion signed with your own Apple Developer team, configure your team's **APNs authentication key** (`.p8` — not an App Store Connect API key) on your Mac:

```sh
chmod 600 /private/path/AuthKey_XXXXXXXXXX.p8

swift-sim notifications configure \
  --key-file "/private/path/AuthKey_XXXXXXXXXX.p8" \
  --key-id "<APNs-key-id>" \
  --team-id "<apple-team-id>" \
  --topic "<companion-bundle-id>"
```

Check or disable push delivery anytime without printing secrets:

```sh
swift-sim notifications status
swift-sim notifications disable
```

## Public Beta Availability

Background APNs pushes can only be signed by the Apple Developer team that owns the installed Companion app's bundle ID:

- **Self-built Companion (your Apple team):** Configure your own APNs `.p8` key on your Mac using `swift-sim notifications configure`.
- **Public TestFlight beta Companion:** Personal developer keys from another Apple team cannot send pushes to the distributed TestFlight bundle ID. The in-app Activity inbox and foreground alerts work out of the box; background push alerts for the public beta depend on the beta's distributed sender configuration.

APNs acceptance confirms that Apple queued the notification — it is never proof that an app update was installed or applied.
