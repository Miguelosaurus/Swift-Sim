# TestFlight

Install **Swift Sim Companion** on your iPhone through Apple TestFlight or by building it directly from Xcode.

## Availability

Swift Sim Companion is distributed through TestFlight public beta when an approved, unexpired build is active:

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

Keep your Mac package and Companion on matching releases:

```sh
swift-sim update
```

Update the iPhone app through TestFlight (or re-run from Xcode if self-built).
