# TestFlight

Install **Swift Sim Companion** on your iPhone through Apple TestFlight or by building it directly from Xcode.

## Availability

As of December 17, 2026, Companion **0.6.15 (23.1)** is available in the public TestFlight beta. The Mac 0.6.28 release keeps the existing Companion connection protocol. Build Companion from source for the improved testing approvals, reconnection and install status. This Mac release does not distribute a new TestFlight build.

- **Join the public beta:** [https://testflight.apple.com/join/HMUUFYNK](https://testflight.apple.com/join/HMUUFYNK) (check [GitHub Releases](https://github.com/Miguelosaurus/Swift-Sim/releases) for current review/expiration status).
- **Build from source anytime:** If the public beta is between reviews or expired, open `Companion/SwiftSimCompanion.xcodeproj` in Xcode, select your Apple Development Team and a unique bundle identifier, and run it directly onto your iPhone.

### What works in the public beta

- Pairing with your Mac over your private Tailnet (QR code or link)
- App Library, build history, **New build**, and temporary install links
- Activity inbox and in-app alerts
- **Test with agent** (opt-in App Testing approval)
- Optional live Mac Simulator previews

For background APNs push availability in the public beta vs. self-built Companions, see [Notifications — Public Beta Availability](NOTIFICATIONS.md#public-beta-availability).

## Keeping Companion and Mac in sync

Update your Mac package through its supported Homebrew updater:

```sh
swift-sim update
```

Update the iPhone app through TestFlight (or re-run from Xcode if self-built).
