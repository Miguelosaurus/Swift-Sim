import test from "node:test";
import { createHash } from "node:crypto";
import { NodeAtomicFileStore } from "../mac-helper/src/infrastructure/nodeAtomicFileStore.js";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readNativeDeviceBinding, requestAppInstall } from "../mac-helper/src/installRequest.js";

const id = "11111111-1111-1111-1111-111111111111";
const identity = { bundle_id: "dev.test.app", bundle_version: "1", build_number: "4",
  executable_uuid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", debug_dylib_uuid: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" };
function fixture(overrides = {}) {
  const calls = [];
  const build = { id, state: "ready", preserveData: true, signing: { deviceInstallable: true },
    app: { bundleIdentifier: "dev.test.app", teamID: "fixture", version: "1", build: "5" },
    project: "/tmp/install-fixture/App.xcodeproj", scheme: "App", artifacts: { ipaPath: "/fixture.ipa" },
    remoteBaseUrl: "https://example.test", token: "abcdefghijklmnopqrstuvwx", expiresAt: new Date(2000000).toISOString() };
  const answer = state => ({ success: true, data: { build_id: id, state, expires_at: 2000, installed: false, requires_ios_confirmation: true } });
  const options = { buildID: id, cwd: "/tmp/install-fixture", now: () => 1000000,
    readBuild: async () => structuredClone(build), digest: async () => "a".repeat(64),
    listBuilds: async () => [launchedBuild()],
    readDeviceBinding: () => ({ boundDevice: "", entryDevices: new Map() }),
    readJournal: async () => [],
    restoreEngine: async () => false,
    offline: async () => ({ success: false, error: "INSTALL_REQUEST_UNAVAILABLE" }),
    control: async request => {
      calls.push(request);
      if (request.action === "status") return { success: true, data: {
        foreground_install_requests: true, client_identity: identity, client_capabilities: ["foreground-install-v1"] } };
      if (request.operation === "status") return { success: false, error: "INSTALL_REQUEST_NOT_FOUND" };
      return answer("waiting");
    }, ...overrides };
  return { options, build, calls, answer };
}
test("scopes a frozen signed build and emits no secrets or installation success", async () => {
  const f = fixture(); const result = await requestAppInstall(f.options);
  assert.equal(result.state, "waiting"); assert.equal(result.installed, false);
  const request = f.calls.at(-1); assert.equal(request.action, "install_request");
  assert.deepEqual(request.selector, identity);
  const value = JSON.parse(request.value);
  assert.equal(value.bundleID, identity.bundle_id); assert.equal(value.buildID, id); assert.equal(value.build, "5");
  assert.equal(value.sha256, "a".repeat(64));
  assert.equal(new URL(value.manifestURL).pathname, `/api/device-builds/${id}/artifact/manifest`);
  assert.ok(!JSON.stringify(result).includes(f.build.token));
  assert.ok(!JSON.stringify(result).includes("manifestURL"));
});
test("repeated command reads prior request without hashing or sending", async () => {
  const f = fixture(); const control = f.options.control;
  f.options.control = req => req.operation === "status" ? f.answer("unconfirmed") : control(req);
  f.options.digest = () => { throw new Error("must not hash again"); };
  assert.equal((await requestAppInstall(f.options)).state, "unconfirmed");
  assert.ok(!f.calls.some(x => x.operation === "enqueue"));
});
for (const [name, mutate, code] of [
  ["expired", f => f.build.expiresAt = new Date(1).toISOString(), "INSTALL_BUILD_UNAVAILABLE"],
  ["revoked", f => f.build.tokenExpiredAt = "revoked", "INSTALL_BUILD_UNAVAILABLE"],
  ["unsigned", f => f.build.signing.deviceInstallable = false, "INSTALL_BUILD_UNAVAILABLE"],
  ["destructive", f => f.build.preserveData = false, "INSTALL_BUILD_UNAVAILABLE"],
  ["wrong project", f => f.options.project = "/another/App.xcodeproj", "INSTALL_SCOPE_REQUIRED"],
  ["wrong scheme", f => f.options.scheme = "Other", "INSTALL_SCOPE_REQUIRED"],
  ["same build", f => f.build.app.build = "4", "INSTALL_ALREADY_RUNNING"],
  ["insecure delivery", f => f.build.remoteBaseUrl = "http://example.test", "INSTALL_BUILD_UNAVAILABLE"],
  ["URL credentials", f => f.build.remoteBaseUrl = "https://secret@example.test", "INSTALL_BUILD_UNAVAILABLE"],
  ["changed artifact", f => f.options.digest = async () => { f.build.artifacts.ipaPath = "/replaced.ipa"; return "a".repeat(64); }, "INSTALL_BUILD_CHANGED"],
  ["revoked during preparation", f => f.options.digest = async () => { f.build.tokenExpiredAt = "now"; return "a".repeat(64); }, "INSTALL_BUILD_CHANGED"],
]) test(`${name} refuses without sending`, async () => {
  const f = fixture(); mutate(f);
  assert.equal((await requestAppInstall(f.options)).code, code);
  assert.ok(!f.calls.some(x => x.operation === "enqueue"));
});
test("old engine and SDK are gated without automatic updates", async () => {
  for (const which of ["engine", "sdk"]) {
    const f = fixture(); const original = f.options.control;
    f.options.control = async request => {
      const response = await original(request);
      if (request.action === "status") {
        if (which === "engine") delete response.data.foreground_install_requests;
        else response.data.client_capabilities = [];
      }
      return response;
    };
    assert.equal((await requestAppInstall(f.options)).code, which === "engine" ? "INSTALL_ENGINE_UPDATE_REQUIRED" : "INSTALL_SDK_UPDATE_REQUIRED");
    assert.ok(!f.calls.some(x => x.operation === "enqueue"));
  }
});
test("missing or unsuccessful engine status never claims an engine update is needed", async () => {
  for (const response of [null, { success: false, error: "UNAVAILABLE" }, { success: true }, { success: true, data: [] }]) {
    const f = fixture(); const original = f.options.control;
    f.options.control = request => request.action === "status" ? response : original(request);
    const result = await requestAppInstall(f.options);
    assert.equal(result.code, "INSTALL_ENGINE_UNAVAILABLE");
    assert.equal(result.nextAction, "check-mac");
    assert.match(result.guidance, /Mac live engine is not responding/);
    assert.ok(!f.calls.some(x => x.operation === "enqueue"));
  }
});

test("install request restores a stopped prepared Debug engine before a single enqueue", async () => {
  const f = fixture(); const control = f.options.control; let restores = 0;
  f.options.control = async action => action.action === "status" && !restores ? null : control(action);
  f.options.restoreEngine = async (scope, guard) => {
    assert.deepEqual(scope, { project: f.build.project, scheme: f.build.scheme });
    await guard();
    restores++;
    return true;
  };
  assert.equal((await requestAppInstall(f.options)).state, "waiting");
  assert.equal(restores, 1);
  assert.equal(f.calls.filter(call => call.operation === "enqueue").length, 1);
});

test("a stopped engine can reconnect before the first tracked Debug launch", async () => {
  const f = fixture({ listBuilds: async () => [] });
  const control = f.options.control;
  let restores = 0;
  f.options.control = request => request.action === "status" && !restores ? null : control(request);
  f.options.restoreEngine = async (_scope, guard) => {
    await guard();
    restores++;
    return true;
  };
  assert.equal((await requestAppInstall(f.options)).state, "waiting");
  assert.equal(restores, 1);
  assert.equal(f.calls.filter(call => call.operation === "enqueue").length, 1);
});

test("failed engine recovery explains why and leaves the install queue alone", async () => {
  const f = fixture({
    control: async () => null,
    restoreEngine: async () => { throw Object.assign(new Error("private detail"), { code: "RECOVERY_NETWORK_REQUIRED" }); },
  });
  const result = await requestAppInstall(f.options);
  assert.equal(result.code, "INSTALL_ENGINE_UNAVAILABLE");
  assert.match(result.guidance, /saved private connection.*install link/);
  assert.doesNotMatch(result.guidance, /private detail/);
});

test("recent verified archive blocks stale live history when the target is disconnected", async () => {
  const f = fixture();
  const archive = { ...fixtureBuild(), configuration: "Debug",
    installation: { state: "verified", verifiedAt: new Date(3000).toISOString() } };
  f.options.listBuilds = () => [launchedBuild(), archive];
  offline(f);
  const result = await requestAppInstall(f.options);
  assert.equal(result.code, "INSTALL_DEBUG_BASELINE_REQUIRED");
  assert.equal(result.nextAction, "open-swift-sim");
  assert.ok(!f.calls.some(call => call.operation === "enqueue"));
});

for (const running of [false, true]) test(`latest installed Release app blocks stale Debug evidence with engine ${running ? "running" : "stopped"}`, async () => {
  const f = fixture();
  const previousRelease = { ...fixtureBuild(), configuration: "Release",
    installation: { state: "verified", verifiedAt: new Date(3000).toISOString() } };
  f.options.listBuilds = () => [launchedBuild(), previousRelease];
  f.options.restoreEngine = () => assert.fail("must not restore a stale Debug session");
  if (running) offline(f);
  else f.options.control = async () => null;
  const result = await requestAppInstall(f.options);
  assert.equal(result.code, "INSTALL_DEBUG_BASELINE_REQUIRED");
  assert.equal(result.nextAction, "open-swift-sim");
  assert.ok(!f.calls.some(call => call.operation === "enqueue"));
});

test("offline request binds verified launch history, never the new compiler capture", async () => {
  const f = fixture(); const original = f.options.control;
  f.options.control = async req => { const response = await original(req); if (req.action === "status") delete response.data.client_identity; return response; };
  assert.equal((await requestAppInstall(f.options)).state, "waiting");
  assert.deepEqual(f.calls.at(-1).selector, identity);
  f.options.listBuilds = () => [launchedBuild({ app: { bundleIdentifier: "other" } })];
  assert.equal((await requestAppInstall(f.options)).code, "INSTALL_RUNNING_APP_REQUIRED");
});
test("status and cancel do not read artifact, build state, or app context", async () => {
  for (const operation of ["status", "cancel"]) {
    const f = fixture({ operation, readBuild: () => { throw new Error("unexpected"); } });
    f.options.control = async request => { f.calls.push(request); return f.answer(operation === "cancel" ? "cancelled" : "prompt-requested"); };
    const result = await requestAppInstall(f.options);
    assert.equal(f.calls.length, 1); assert.equal(result.installed, false);
    assert.equal(result.requiresIOSConfirmation, true);
  }
});
test("lost enqueue reply stays uncertain and never auto retries", async () => {
  const f = fixture(); const original = f.options.control;
  f.options.control = async request => { const value = await original(request); if (request.operation === "enqueue") throw new Error("lost"); return value; };
  assert.equal((await requestAppInstall(f.options)).code, "INSTALL_REQUEST_UNAVAILABLE");
  assert.equal(f.calls.filter(x => x.operation === "enqueue").length, 1);
});
test("actual artifact hashing and real project-directory scope", async t => {
  const root = mkdtempSync(join(tmpdir(), "swift-sim-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "App.xcodeproj")); writeFileSync(join(root, "App.ipa"), "signed fixture bytes");
  const f = fixture({ cwd: root }); delete f.options.digest;
  f.build.project = join(root, "App.xcodeproj"); f.build.artifacts.ipaPath = join(root, "App.ipa");
  assert.equal((await requestAppInstall(f.options)).state, "waiting");
  symlinkSync(join(root, "App.ipa"), join(root, "link.ipa")); f.build.artifacts.ipaPath = join(root, "link.ipa");
  const before = f.calls.filter(x => x.operation === "enqueue").length;
  assert.equal((await requestAppInstall(f.options)).outcome, "needs-user-action");
  assert.equal(f.calls.filter(x => x.operation === "enqueue").length, before);
});

test("a new-build compilation capture never counts as an installed app observation", async () => {
  const f = fixture(); const original = f.options.control;
  f.options.control = async request => {
    const result = await original(request);
    if (request.action === "status") delete result.data.client_identity;
    return result;
  };
  f.options.listBuilds = () => [];
  assert.equal((await requestAppInstall(f.options)).code, "INSTALL_RUNNING_APP_REQUIRED");
  assert.ok(!f.calls.some(x => x.operation === "enqueue"));
});

function launchedBuild(overrides = {}) {
  return { ...fixtureBuild(), configuration: "Debug", createdAt: new Date(100).toISOString(),
    liveReload: { eligible: true, compilerReady: true, recovery: { completedAt: 500,
      provenance: { binaryIdentity: identity } } },
    installation: { state: "launch-confirmed", lastSeenAt: new Date(1000).toISOString(),
      launchFingerprint: "c".repeat(64), launchProcessFingerprint: "c".repeat(64) }, ...overrides };
}
function fixtureBuild() {
  return { id: "22222222-2222-2222-2222-222222222222", state: "ready", signing: { deviceInstallable: true },
    project: "/tmp/install-fixture/App.xcodeproj", scheme: "App",
    app: { bundleIdentifier: identity.bundle_id, teamID: "fixture", version: "1", build: "4" } };
}
function offline(f) {
  const original = f.options.control;
  f.options.control = async request => {
    const result = await original(request);
    if (request.action === "status") delete result.data.client_identity;
    return result;
  };
}
for (const [name, mutate] of [
  ["wrong bundle", b => b.app.bundleIdentifier = "dev.other.app"],
  ["wrong team", b => b.app.teamID = "other"],
  ["unverified", b => b.installation.state = "requested"],
  ["missing receipt", b => delete b.installation.launchFingerprint],
  ["future receipt", b => b.installation.lastSeenAt = new Date(2000000).toISOString()],
  ["unsigned", b => b.signing.deviceInstallable = false],
  ["no compiler proof", b => b.liveReload.compilerReady = false],
  ["wrong binary", b => b.liveReload.recovery.provenance.binaryIdentity = { ...identity, build_number: "3" }],
]) test(`offline history rejects ${name}`, async () => {
  const f = fixture(); offline(f);
  const b = launchedBuild(); mutate(b); f.options.listBuilds = () => [b];
  assert.equal((await requestAppInstall(f.options)).code, "INSTALL_RUNNING_APP_REQUIRED");
  assert.ok(!f.calls.some(x => x.operation === "enqueue"));
});
test("offline history matches same app signed from another checkout or worktree while preserving build scope", async () => {
  const f = fixture({
    project: "/tmp/detached-worktree-189/App.xcodeproj",
    scheme: "App",
    cwd: "/tmp/unrelated-caller",
  });
  f.build.project = "/tmp/detached-worktree-189/App.xcodeproj";
  offline(f);
  const fromMainCheckout = launchedBuild({ project: "/Users/dev/MainCheckout/App.xcodeproj", scheme: "App" });
  f.options.listBuilds = () => [fromMainCheckout];
  const queued = await requestAppInstall(f.options);
  assert.equal(queued.state, "waiting");
  assert.deepEqual(f.calls.at(-1).selector, identity);

  // Calling with the main checkout's project against the detached build still fails the saved build's scope check.
  const wrongScope = await requestAppInstall({ ...f.options, project: "/Users/dev/MainCheckout/App.xcodeproj" });
  assert.equal(wrongScope.code, "INSTALL_SCOPE_REQUIRED");
  assert.equal(f.calls.filter(x => x.operation === "enqueue").length, 1);

  // A newer verified Release build of the same bundle and team from another checkout still blocks stale Debug history.
  const newerRelease = { ...fixtureBuild(), project: "/Users/dev/ReleaseCheckout/App.xcodeproj", scheme: "AppRelease",
    configuration: "Release", installation: { state: "verified", verifiedAt: new Date(3000).toISOString() } };
  f.options.listBuilds = () => [fromMainCheckout, newerRelease];
  assert.equal((await requestAppInstall(f.options)).code, "INSTALL_DEBUG_BASELINE_REQUIRED");
  assert.equal(f.calls.filter(x => x.operation === "enqueue").length, 1);
});
test("offline history enforces device identity when recorded and fails closed on corrupt device binding", async t => {
  const f = fixture({ project: "/tmp/worktree-b/App.xcodeproj", scheme: "App" });
  f.build.project = "/tmp/worktree-b/App.xcodeproj";
  offline(f);
  const otherPhoneTransfer = launchedBuild({
    project: "/Users/dev/MainCheckout/App.xcodeproj",
    ipaTransfer: { state: "completed", completedDeviceUDID: "device-other" },
  });
  f.options.readDeviceBinding = () => ({ boundDevice: "device-target", entryDevices: new Map() });
  f.options.listBuilds = () => [otherPhoneTransfer];
  assert.equal((await requestAppInstall(f.options)).code, "INSTALL_RUNNING_APP_REQUIRED");
  assert.ok(!f.calls.some(x => x.operation === "enqueue"));

  const otherPhoneNative = launchedBuild({ project: "/Users/dev/MainCheckout/App.xcodeproj" });
  f.options.readDeviceBinding = () => ({
    boundDevice: "device-target",
    entryDevices: new Map([[otherPhoneNative.id, "device-other"]]),
  });
  f.options.listBuilds = () => [otherPhoneNative];
  assert.equal((await requestAppInstall(f.options)).code, "INSTALL_RUNNING_APP_REQUIRED");
  assert.ok(!f.calls.some(x => x.operation === "enqueue"));

  // A Release install on another phone does not block the bound phone's matching Debug receipt.
  const samePhone = launchedBuild({
    id: "33333333-3333-3333-3333-333333333333",
    project: "/Users/dev/MainCheckout/App.xcodeproj",
    ipaTransfer: { state: "completed", completedDeviceUDID: "device-target" },
  });
  const otherPhoneRelease = {
    ...fixtureBuild(),
    id: "44444444-4444-4444-4444-444444444444",
    configuration: "Release",
    installation: { state: "verified", verifiedAt: new Date(3000).toISOString() },
    ipaTransfer: { state: "completed", completedDeviceUDID: "device-other" },
  };
  f.options.readDeviceBinding = () => ({ boundDevice: "device-target", entryDevices: new Map() });
  f.options.listBuilds = () => [samePhone, otherPhoneRelease];
  assert.equal((await requestAppInstall(f.options)).state, "waiting");
  assert.deepEqual(f.calls.at(-1).selector, identity);

  // Real native-build-delivery journal reading and fail-closed validation.
  const root = mkdtempSync(join(tmpdir(), "swift-sim-native-binding-"));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const key = createHash("sha256").update("fixture:dev.test.app").digest("hex");
  const journalPath = join(root, `${key}.json`);
  writeFileSync(journalPath, JSON.stringify({
    schema: 1,
    boundDevice: "device-target",
    entries: { [samePhone.id]: { deviceUDID: "device-target" } },
  }), { mode: 0o600 });
  const loaded = readNativeDeviceBinding("fixture", "dev.test.app", root);
  assert.equal(loaded.boundDevice, "device-target");
  assert.equal(loaded.entryDevices.get(samePhone.id), "device-target");

  writeFileSync(journalPath, "{", { mode: 0o600 });
  f.options.readDeviceBinding = (team, bundle) => readNativeDeviceBinding(team, bundle, root);
  assert.equal((await requestAppInstall(f.options)).code, "INSTALL_QUEUE_UNAVAILABLE");
});
test("latest verified launch wins, ties refuse, a confirmed target never falls back to an older build", async () => {
  const f = fixture(); offline(f);
  const old = launchedBuild();
  const current = structuredClone(old);
  current.installation.lastSeenAt = new Date(2000).toISOString();
  current.app.build = "6";
  current.liveReload.recovery.provenance.binaryIdentity.build_number = "6";
  f.options.listBuilds = () => [old, current];
  assert.equal((await requestAppInstall(f.options)).state, "waiting");
  assert.equal(f.calls.at(-1).selector.build_number, "6");
  old.installation.lastSeenAt = current.installation.lastSeenAt;
  assert.equal((await requestAppInstall(f.options)).code, "INSTALL_RUNNING_APP_REQUIRED");
  current.installation.lastSeenAt = new Date(3000).toISOString();
  current.app.build = "5"; current.liveReload.recovery.provenance.binaryIdentity.build_number = "5";
  assert.equal((await requestAppInstall(f.options)).code, "INSTALL_RUNNING_APP_REQUIRED");
});
test("connected app and status/cancel/duplicate do not scan launch history", async () => {
  const f = fixture({
    listBuilds: () => { throw Error("unexpected history scan"); },
    readDeviceBinding: () => { throw Error("unexpected device binding scan"); },
  });
  assert.equal((await requestAppInstall(f.options)).state, "waiting");
  for (const operation of ["status", "cancel"]) {
    f.options.operation = operation; f.options.control = () => f.answer("cancelled");
    assert.equal((await requestAppInstall(f.options)).state, "cancelled");
  }
});

test("documented cancellation works with a stopped engine, prunes old history, and never retracts an admitted handoff", async t => {
  const { spawnSync } = await import("node:child_process");
  const home = mkdtempSync(join(tmpdir(), "swift-sim-offline-install-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".swift-sim"), { mode: 0o700 });
  const path = join(home, ".swift-sim", "install-requests.json");
  const now = Date.now() / 1000;
  const older = "22222222-2222-2222-2222-222222222222";
  const entries = [{ id: older, selector: identity, value: "fixture", state: "prompt-requested", expiresAt: now - 86401 },
    { id, selector: identity, value: "fixture", state: "unconfirmed", expiresAt: now + 60 }];
  writeFileSync(path, JSON.stringify(entries), { mode: 0o600 });
  const cli = new URL("../mac-helper/bin/swift-sim-entry.js", import.meta.url).pathname;
  const run = (buildID, operation) => spawnSync(process.execPath, [cli, "request-install", "--build-id", buildID, operation], {
    env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 15000,
  });
  const active = run(id, "--cancel");
  assert.equal(active.status, 0, active.stderr);
  const pending = JSON.parse(active.stdout);
  assert.equal(pending.code, "INSTALL_HANDOFF_PENDING"); assert.equal(pending.nextAction, "check-status");
  assert.equal(new NodeAtomicFileStore().readJSONSync(path).length, 1, "expired tombstone was removed without clearing active uncertainty");
  const expired = run(older, "--status");
  assert.equal(JSON.parse(expired.stdout).code, "INSTALL_REQUEST_NOT_FOUND");
  assert.equal(new NodeAtomicFileStore().readJSONSync(path)[0].state, "unconfirmed");
  writeFileSync(path, "{");
  const malformed = JSON.parse(run(id, "--cancel").stdout);
  assert.equal(malformed.code, "INSTALL_QUEUE_UNAVAILABLE"); assert.equal(malformed.nextAction, "check-mac");
  assert.equal(new NodeAtomicFileStore().readTextSync(path), "{", "corrupt evidence is preserved");
});

test("legacy handoff status does not invent completion from tombstone retention", async () => {
  const f = fixture();
  f.options.operation = "status"; f.options.now = () => (2000 + 86400) * 1000;
  f.options.control = async () => f.answer("prompt-requested");
  const result = await requestAppInstall(f.options);
  assert.equal(result.state, "prompt-requested"); assert.equal(result.nextAction, "confirm-install");
});

test("stale waiting request for a launch-confirmed build is cancelled via engine before retrying enqueue", async () => {
  const staleID = "22222222-2222-2222-2222-222222222222";
  const f = fixture();
  const staleBuild = launchedBuild({ id: staleID, app: { ...f.build.app, build: "4" } });
  let cancelled = false;
  f.options.readBuild = async value => value === staleID ? structuredClone(staleBuild) : structuredClone(f.build);
  f.options.readJournal = async () => [{ id: staleID, state: "waiting", selector: identity, expiresAt: 1500 }];
  const original = f.options.control;
  f.options.control = async req => {
    if (req.operation === "cancel" && req.build_id === staleID) {
      f.calls.push(req);
      cancelled = true;
      return { success: true, data: { build_id: staleID, state: "cancelled", expires_at: 1500, installed: false, requires_ios_confirmation: true } };
    }
    if (req.operation === "enqueue" && !cancelled) {
      f.calls.push(req);
      return { success: false, error: "INSTALL_REQUEST_CONFLICT" };
    }
    return original(req);
  };
  const result = await requestAppInstall(f.options);
  assert.equal(result.state, "waiting");
  assert.equal(result.buildID, id);
  assert.ok(f.calls.some(req => req.operation === "cancel" && req.build_id === staleID));
  assert.equal(f.calls.filter(req => req.operation === "enqueue").length, 2);
});

test("older waiting request installed via Companion without launch receipt is superseded for same app and device, and waiting triggers notifyInstall", async () => {
  const olderID = "44444444-4444-4444-4444-444444444444";
  const f = fixture();
  f.build.createdAt = new Date(500_000).toISOString();
  const notified = [];
  f.options.notifyInstall = id => notified.push(id);
  const olderCompanionInstall = {
    ...f.build,
    id: olderID,
    createdAt: new Date(400_000).toISOString(),
    app: { ...f.build.app, build: "4.5" },
    installation: { state: "requested" },
    ipaTransfer: { state: "completed", completedDeviceUDID: "device-a" },
  };
  let cancelled = false;
  f.options.readDeviceBinding = () => ({ boundDevice: "device-a", entryDevices: new Map() });
  f.options.readBuild = async value => value === olderID ? structuredClone(olderCompanionInstall) : structuredClone(f.build);
  f.options.readJournal = async () => [{ id: olderID, state: "waiting", selector: identity, expiresAt: 1500 }];
  const original = f.options.control;
  f.options.control = async req => {
    if (req.operation === "cancel" && req.build_id === olderID) {
      f.calls.push(req);
      cancelled = true;
      return { success: true, data: { build_id: olderID, state: "cancelled", expires_at: 1500, installed: false, requires_ios_confirmation: true } };
    }
    if (req.operation === "enqueue" && !cancelled) {
      f.calls.push(req);
      return { success: false, error: "INSTALL_REQUEST_CONFLICT" };
    }
    return original(req);
  };
  const result = await requestAppInstall(f.options);
  assert.equal(result.state, "waiting");
  assert.deepEqual(notified, [id]);
  assert.ok(f.calls.some(req => req.operation === "cancel" && req.build_id === olderID));

  // Same older build on a DIFFERENT device must never be auto-cancelled.
  const otherDevice = fixture();
  otherDevice.build.createdAt = new Date(500_000).toISOString();
  otherDevice.options.readDeviceBinding = () => ({ boundDevice: "device-b", entryDevices: new Map() });
  otherDevice.options.readBuild = async value => value === olderID ? structuredClone(olderCompanionInstall) : structuredClone(otherDevice.build);
  otherDevice.options.readJournal = async () => [{ id: olderID, state: "waiting", selector: identity, expiresAt: 1500 }];
  const origOther = otherDevice.options.control;
  otherDevice.options.control = async req => req.operation === "enqueue"
    ? (otherDevice.calls.push(req), { success: false, error: "INSTALL_REQUEST_CONFLICT" })
    : origOther(req);
  const refused = await requestAppInstall(otherDevice.options);
  assert.equal(refused.code, "INSTALL_REQUEST_CONFLICT");
  assert.equal(refused.conflictingBuildID, olderID);
  assert.ok(!otherDevice.calls.some(req => req.operation === "cancel"));
});

test("genuine waiting or handed-off conflict is never auto-cancelled and reports actionable details", async () => {
  for (const state of ["waiting", "opening", "prompt-requested", "unconfirmed"]) {
    const otherID = "33333333-3333-3333-3333-333333333333";
    const f = fixture();
    f.build.createdAt = new Date(400_000).toISOString();
    const pendingOther = { ...f.build, id: otherID, createdAt: new Date(500_000).toISOString(), app: { ...f.build.app, build: "6" }, installation: { state: "requested" } };
    f.options.readBuild = async value => value === otherID ? structuredClone(pendingOther) : structuredClone(f.build);
    f.options.readJournal = async () => [{ id: otherID, state, selector: identity, expiresAt: 1800 }];
    const original = f.options.control;
    f.options.control = async req => {
      if (req.operation === "enqueue") {
        f.calls.push(req);
        return { success: false, error: "INSTALL_REQUEST_CONFLICT" };
      }
      return original(req);
    };
    const result = await requestAppInstall(f.options);
    assert.equal(result.code, "INSTALL_REQUEST_CONFLICT");
    assert.equal(result.conflictingBuildID, otherID);
    assert.equal(result.conflictingState, state);
    assert.equal(result.resolvesAt, new Date(1800 * 1000).toISOString());
    assert.equal(result.nextAction, "check-status");
    assert.match(result.guidance, new RegExp(otherID));
    assert.match(result.guidance, state === "waiting" ? /--cancel/ : /--status/);
    assert.ok(!f.calls.some(req => req.operation === "cancel"), `${state} conflict must never be auto-cancelled`);
  }
});
