# App Library

The **Apps** tab in **Swift Sim Companion** lists the iPhone apps built from your paired Mac, their latest versions, and honest installation status.

## What you can do in the App Library

- **Browse apps & pull to refresh:** Pull down to sync the latest builds, icons, and activity from your paired Mac over your private Tailnet.
- **Inspect build history:** Tap any app to see its version, build number, configuration, installation status, and recent builds.
- **Start a New build from your iPhone:** Tap **New build** to compile your Mac's current working tree (including uncommitted edits) without leaving your phone. Swift Sim never runs Git commands on your repo.
- **Reuse an existing build:** Tap **Create new install link** on a saved build to publish a fresh temporary link without recompiling.
- **Open Test with agent:** Tap **Test** on an app's detail page to review or approve an opt-in UI testing request (see [App Testing](APP_CONTROL.md)).
- **Copy redacted diagnostics:** If something fails, open **Details → Copy details** to copy a redacted report (with build/request IDs and no secrets) to paste into your coding agent.

## Understanding installation status

Swift Sim separates requesting an install from proving it succeeded:

| Status | Meaning |
| --- | --- |
| **Ready to install** | Signed `.ipa` is staged and ready to install. |
| **Preparing install link** | Signed `.ipa` is saved; Swift Sim is opening its install connection. |
| **Install requested** | iOS accepted the install handoff; confirm **Install** on your iPhone. |
| **Installed** | Verified on your iPhone through Apple device inventory (or saved Debug launch evidence for that exact build). |
| **Different version installed** | Another version/build of this bundle ID is currently on the linked iPhone. |
| **Not installed** | Confirmed absent on the linked iPhone. |

If you have multiple Xcode-paired iPhones, link the one you want Companion to check for installed versions:

```sh
swift-sim link-inventory-device --device <device-id>
```

The command prints a pairing-scoped link (`swift-sim://inventory-device?...`). Open and confirm that link in **Swift Sim Companion** on the intended iPhone to complete binding.

## Deleting apps and clearing history

Deleting an app from Swift Sim removes its saved builds and library metadata from your Mac helper — it never uninstalls the app from your iPhone or deletes your source code.
