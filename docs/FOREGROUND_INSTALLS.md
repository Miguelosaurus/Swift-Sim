# Foreground install requests (experimental)

An agent can ask an integrated Debug app to show Apple's installation prompt for
its next signed build. The user confirms Install and, if iOS asks, Download over
cellular. No App Testing session, accessibility action, screen capture, copied
link, or navigation through Swift Sim is required for this handoff.

This path needs the matching updated iOS Debug SDK and local engine. It is opt-in;
normal `deliver-change`, builds, hot reload and notifications are unchanged.
The SDK path is physically qualified for Zenics Debug44 →46 on owner-confirmed
cellular, with native binary identity and the normal installed-and-launched
receipt. Debug46 →47 additionally qualified queueing while locked/disconnected
on cellular, followed by the prompt on returning to Zenics and an exact Debug47
launch receipt. The owner confirmed data/settings survived the earlier install.
This is a
foreground handoff with manual iOS confirmation, not unattended installation.

An unavailable Mac live engine does not prove an old engine or phone SDK.
`INSTALL_ENGINE_UNAVAILABLE` means its status could not be read; check the Mac
or use the existing saved build's install link. `INSTALL_ENGINE_UPDATE_REQUIRED`
requires a responding Mac engine that lacks foreground-install support.
`INSTALL_SDK_UPDATE_REQUIRED` refers to the target Debug app, not the Companion.

The native developer connection can install a signed build with the target app
closed, in the background, or running an archive or older SDK. Xcode must be
able to query the selected paired iPhone, and the build must preserve the app's
signing identity. If the signed profile allows several devices, run
`swift-sim deliver-build` with `--device <device-id>` once. An install or an
exact installed version check saves the selection for the app and signing team.
A completed download can settle early only with inventory from its identified
recipient or the single device allowed by its verified signed profile. A signing-team
conflict stops delivery before Swift Sim offers an install link.

After a Mac restart or engine crash, Swift Sim can restore an engine session
bound to the exact project, scheme and private host. After upgrading from an
older session that lacks that scope, run
`swift-sim live-start --project <project> --scheme <scheme>` once on the Mac.
The foreground prompt requires a compatible Debug app and an exact binary
identity.

## Agent workflow

Build normally, then use that ready build's ID from the matching project:

```sh
swift-sim request-install --build-id <build-id>
swift-sim request-install --build-id <build-id> --status
swift-sim request-install --build-id <build-id> --cancel
```

For a caller outside the project, provide its `--project` or `--workspace` and
optionally `--scheme`. The command reads the authority-selected build store,
checks signing/delivery readiness and project scope, hashes the local IPA, and
revalidates the saved record before submission. It never starts a build, renews
an expired link, enrolls a device, or uninstalls an app.

For the qualified cellular path, create the build using the existing paired
Mac's private HTTPS delivery origin (`build-device --remote-base-url <origin>`).
Reuse its configured Tailscale HTTPS route; do not add a listener or alter
unrelated routing. The public quick-tunnel handoff showed the prompt but its
install failed during qualification; the same workflow succeeded over the
private route. That is not proof that every public-tunnel install fails.

The request targets the same bundle and exact currently installed Debug binary.
When connected, it uses the engine's current identity. Otherwise it lazily reads
the existing helper-owned launch history for this bundle, signing team and
device across checkouts. The latest unambiguous confirmed Debug binary becomes a future exact-
match selector, even after building the update replaces the compilation capture.
History does not prove current reachability or authorize a different binary.
Missing or ambiguous history requires opening the installed app once. A compiler
capture alone never proves installation. Ambiguous matching clients remain waiting.

The existing connection's identity/foreground and hot-reload completion events
wake a bounded queue in the existing engine. Background, locked, unavailable or
busy apps remain waiting. Returning to the matching app can continue the request
until its original delivery expiry (at most two hours). Unlocking alone does not
promise foregrounding, a working connection, or an installer prompt.

## Results and retries

- `waiting`: no install handoff has been attempted.
- `opening`: a durable fence was saved before the one permitted handoff.
- `prompt-requested`: `UIApplication.open` accepted the handoff. This does not
  prove that a prompt appeared, that the user confirmed, or that installation
  finished.
- `unconfirmed`: the reply was lost or the engine restarted around handoff.
  Inspect the phone; this request will not replay automatically.
- `rejected`, `cancelled`, `expired`: terminal without an installation claim.

Repeating the command reads the existing build-ID receipt. It cannot renew or
resubmit that request. Cancel affects waiting work; it cannot withdraw an iOS
prompt already handed off. Normal installed-build/launch verification remains
separate. This prototype does not automatically open the replacement app.

The private journal retains at most 32 requests and tombstones for one day after
link expiry; retention does not fence installation. Delivering a newer build
atomically revokes older unstarted handoffs and marks their build records
`superseded`. Gateway IPA admission and revocation share the build transaction.
One active stream per build fences until completion, disconnect or capability
expiry; its process identity prevents a crashed gateway leaving a live fence.
Completed downloads fence for three minutes, matching the native install budget,
or until same-or-newer inventory proves completion. This settling budget is not
an iOS completion guarantee. Typed results give `code`, `nextAction`, `resolvesAt`.
The cleanup tick prunes journal tombstones only while the engine is provably
stopped; an active engine owns its cached journal. Offline cancellation uses
that same ownership check.

Native installation uses its existing per-app lock and bounded journal. A lost
reply resolves when dated inventory shows that version or a newer version for
the same app. Resolved staging is then removed, so a newer build can proceed.
Expiry alone never proves an admitted native installer stopped. Reconnect the
original phone and check status to resolve that case; an active installer keeps
its lock and returns an explicit wait action. Terminal native receipts expire one day after link expiry,
during the next native/status transaction.

The foreground journal contains the temporary install capability and stays local
with owner-only permissions. There is no new timer, socket, watcher or helper process.
The phone reuses its developer-tool ledger; Release SDK objects exclude this
runtime. This is an OTA handoff through the existing Debug connection, not a new
native cellular InstallationProxy transport or a system-wide install facility.

## Can the iOS prompt be removed?

Research checked 2026-11-07: no supported prompt-suppression option was found for
this Debug OTA handoff. UIApplication.open hands a URL to the system; its success
callback is not an install receipt. Ordinary developer pairing does not give a
sandboxed Debug app the management authority to install another build silently.

Apple documents silent initial managed-app installs on supervised devices.
Unsupervised devices require initial installation or management approval;
updates to already-managed apps can be silent, with a foreground-app exception.
Declarative managed updates can occur while the device is locked. These are
management workflows, not a small switch on the current developer-paired path.
Eligibility of our development-signed artifacts in such a workflow has not been
qualified. No enrollment, supervision, management profile or private bypass is
part of this feature. Keep the native confirmation for the lean personal-device
workflow; revisit management only as an explicit separate product decision.

Sources: [Apple managed-app distribution](https://support.apple.com/guide/deployment/distribute-managed-apps-dep575bfed86/web),
[UIApplication.open](https://developer.apple.com/documentation/uikit/uiapplication/open(_:options:completionhandler:)).


## Xcode installation and library synchronization

A saved build installed through Swift Sim's native Xcode route writes dated
Apple inventory proof to the normal build store. The paired Companion receives
that installation state through its existing app-library synchronization; no
install-link tap is required. Installer completion and app launch remain separate.
Re-reading an old native receipt preserves its original observation time and
cannot override a newer different-version/not-installed check or newer exact
launch proof. A superseded receipt does not report a current Installed result.

Pressing Run directly in Xcode outside Swift Sim does not automatically create
a saved IPA/history entry or register that binary's compiler context. A matching
catalogued Debug binary can receive normal exact launch confirmation; a new
binary, even reusing a version/build number, cannot inherit the old binary's
hot-reload baseline. Native inventory verifies version/build, not executable UUIDs.
Last-confirmed installation history is not continuous device attestation. Full
automatic import of arbitrary external Xcode builds is not implemented.


The helper can now surface a recently observed **untracked Debug build** for an
already registered app. It reuses the existing authenticated engine-status
observation and keeps one small in-memory hint for at most 30 seconds. The
Companion labels the observed version/build separately and calls the old catalog
entry “Latest Saved Build.” The detection carries its observation time and can
survive briefly while the user switches from the Debug app to Swift Sim.
It disappears on the next render/sync after expiry or a matching known binary.

This needs an integrated Debug app, an existing qualified project capture and an
unambiguous registered bundle/team. It cannot detect arbitrary apps without the
SDK. Detection creates no history record, IPA, Installed proof, compiler map or
install action. Helper restart clears it; old clients ignore the optional field.
No additional timer, network call, source watcher or phone SDK is introduced.
