import assert from "node:assert/strict";
import test from "node:test";
import { createDeviceBuildRuntimeController } from "../mac-helper/src/deviceBuildRuntimeController.js";

import { announceReadyBuild } from "../mac-helper/src/cliRuntimeBoundary.js";
import { NOTIFICATION_UNAVAILABLE } from "../mac-helper/src/deviceBuildRuntimeController.js";
import { publicDeviceBuild } from "../mac-helper/src/deviceBuilder.js";
import { managedDeliveryError } from "../mac-helper/src/managedDeliveryClient.js";

const FIXED_NOW = "2026-08-10T22:00:00.000Z";

function build(id = "build-1") {
  return {
    id,
    state: "queued",
    scheme: "App",
    installTTLMinutes: 60,
    control: { cancelPath: `/tmp/${id}.cancelled` },
    delivery: { mode: "quick-tunnel" },
    logs: [],
  };
}

function harness(overrides = {}) {
  const saved = [];
  const cancelled = [];
  const stopped = [];
  const signals = [];
  const builds = [];
  const cleanupJobs = [];
  let counter = 0;
  const store = {
    create(input) {
      const value = { ...build(`build-${++counter}`), ...input, logs: [] };
      builds.push(value);
      return value;
    },
    save(value) {
      saved.push({ id: value.id, state: value.state, logs: [...(value.logs || [])] });
      return value;
    },
    list: () => builds,
    nextBuildNumber: (_app, current) => String(Number(current || 0) + 1),
    listDeliveryReferenceCleanupJobs: () => cleanupJobs,
    completeDeliveryReferenceCleanupJob: (id) => saved.push({ complete: id }),
    failDeliveryReferenceCleanupJob: (id, error) => saved.push({ failed: id, error: String(error) }),
  };
  const delivery = {
    async ensure() {
      return {
        generation: "generation-1",
        provider: "cloudflare-quick-tunnel",
        publicBaseUrl: "https://build.trycloudflare.com",
        expiresAt: "2026-08-10T23:00:00.000Z",
      };
    },
    stopGeneration(generation, options) {
      stopped.push([generation, options.referenceID]);
      return true;
    },
    statuses: () => [],
  };
  const deps = {
    store,
    delivery,
    pathExists: () => false,
    clock: {
      now: () => new Date(FIXED_NOW),
      monotonicMilliseconds: () => 0,
      async sleep() {},
    },
    capabilityExpiresAt: ({ ttlMinutes, deliveryExpiresAt, now }) =>
      `${ttlMinutes}:${deliveryExpiresAt}:${new Date(now).toISOString()}`,
    async runBuild(value) {
      value.state = "exporting";
    },
    async announceReadyBuild() {},
    requestCancellation(value, reason) {
      cancelled.push([value.id, reason]);
      return true;
    },
    async terminateRecordedWorker() {
      return true;
    },
    signals: {
      once(signal, listener) { signals.push(["once", signal, listener]); },
      off(signal, listener) { signals.push(["off", signal, listener]); },
    },
    ...overrides,
  };
  return { deps, store, delivery, saved, cancelled, stopped, signals, builds, cleanupJobs };
}

test("device build runtime requires explicit persistence, delivery, clock, build, and signal seams", () => {
  assert.throws(() => createDeviceBuildRuntimeController({}), /requires store\.create/);
  const { deps } = harness({ clock: undefined });
  assert.throws(() => createDeviceBuildRuntimeController(deps), /requires clock\.now/);
});

test("createBuild preserves validation, defaults, and build-setting projection", async () => {
  const { deps, builds } = harness();
  const runtime = createDeviceBuildRuntimeController(deps);
  await assert.rejects(runtime.createBuild({}), /Missing required scheme/);
  await assert.rejects(
    runtime.createBuild({ scheme: "App", delivery: "custom" }),
    /requires --remote-base-url/,
  );
  await assert.rejects(
    runtime.createBuild({ scheme: "App", delivery: "invalid" }),
    /must be custom, quick-tunnel, or managed-tunnel/,
  );
  const created = await runtime.createBuild({
    project: "App.xcodeproj",
    scheme: "App",
    "build-setting": ["A=1", "B=2"],
    "allow-provisioning-updates": 1,
    "replace-app-data": true,
  });
  assert.equal(created.scheme, "App");
  assert.equal(created.delivery, "quick-tunnel");
  assert.deepEqual(created.buildSettings, ["A=1", "B=2"]);
  assert.equal(created.allowProvisioningUpdates, true);
  assert.equal(created.preserveData, false);
  assert.equal(builds.length, 1);
});

test("prepareDelivery preserves custom and quick-tunnel projections with clock-owned expiry", async () => {
  const { deps, saved, stopped } = harness();
  const runtime = createDeviceBuildRuntimeController(deps);
  const custom = { ...build("custom"), remoteBaseUrl: "https://example.test", delivery: { mode: "custom" } };
  await runtime.prepareDelivery(custom);
  assert.equal(custom.state, "ready");
  assert.equal(custom.delivery.provider, "user-configured");
  assert.match(custom.expiresAt, /^60::2026-08-10T22:00:00\.000Z$/);

  const quick = build("quick");
  await runtime.prepareDelivery(quick);
  assert.equal(quick.state, "ready");
  assert.equal(quick.remoteBaseUrl, "https://build.trycloudflare.com");
  assert.equal(quick.delivery.referenceID, "build:quick");
  assert.ok(quick.logs.includes("Temporary HTTPS install link is ready. Tailscale is not required."));
  assert.equal(stopped.length, 0);
  assert.ok(saved.some((entry) => entry.id === "quick" && entry.state === "ready"));
});

test("a refused Quick Tunnel delivers a finished build over the private Tailscale route", async () => {
  const announced = [];
  const refused = new Error("Cloudflare rate-limited the temporary install link (HTTP 429 / error 1015).");
  const { deps, saved } = harness({
    privateDeliveryBaseUrl: async () => "https://mac.tailnet.ts.net",
    async announceReadyBuild(id) { announced.push(id); },
  });
  deps.delivery.ensure = async () => { throw refused; };
  const runtime = createDeviceBuildRuntimeController(deps);
  const created = await runtime.createBuild({ scheme: "App" });
  const ready = await runtime.runCliBuild(created);
  assert.equal(ready.state, "ready");
  assert.equal(ready.remoteBaseUrl, "https://mac.tailnet.ts.net");
  assert.deepEqual(ready.delivery, { mode: "custom", provider: "user-configured", expiresAt: ready.expiresAt });
  assert.ok(ready.logs.some((line) => line.includes("rate-limited") && line.includes("private Tailscale route")));
  assert.deepEqual(announced, [created.id]);
  assert.ok(!saved.some((entry) => entry.id === created.id && entry.state === "failed"));
});

test("a refused Quick Tunnel still fails with its real cause when no private route is ready", async () => {
  const refused = new Error("Cloudflare rate-limited the temporary install link (HTTP 429 / error 1015).");
  for (const privateDeliveryBaseUrl of [undefined, async () => "", async () => { throw new Error("offline"); }]) {
    const { deps } = harness(privateDeliveryBaseUrl ? { privateDeliveryBaseUrl } : {});
    deps.delivery.ensure = async () => { throw refused; };
    const runtime = createDeviceBuildRuntimeController(deps);
    const quick = build("quick");
    await assert.rejects(runtime.prepareDelivery(quick), refused);
    assert.equal(quick.state, "failed");
    assert.equal(quick.remoteBaseUrl, undefined);
    assert.ok(quick.logs.includes(refused.message));
  }
});

test("renewals do not swap a Quick Tunnel build onto the private route", async () => {
  const refused = new Error("Tunnel exited before expiry (1).");
  const { deps } = harness({ privateDeliveryBaseUrl: async () => "https://mac.tailnet.ts.net" });
  deps.delivery.ensure = async () => { throw refused; };
  const runtime = createDeviceBuildRuntimeController(deps);
  const renewal = { ...build("renewal"), state: "ready", pendingRenewal: { id: "r1" } };
  await assert.rejects(runtime.prepareDelivery(renewal, { markBuildFailed: false }), refused);
  assert.equal(renewal.remoteBaseUrl, undefined);
  assert.equal(renewal.delivery.mode, "quick-tunnel");
});

test("an enrolled Mac uses the named route by default and honors an explicit Quick Tunnel", async () => {
  const { deps, delivery } = harness();
  const options = [];
  delivery.managedDeliveryEnabled = () => true;
  const ensure = delivery.ensure;
  delivery.ensure = async (input) => {
    options.push(input);
    const result = await ensure();
    return input.managed ? { ...result, publicBaseUrl: "https://install-one.example.test" } : result;
  };
  const runtime = createDeviceBuildRuntimeController(deps);
  assert.equal((await runtime.createBuild({ scheme: "App" })).delivery, "managed-tunnel");
  assert.equal((await runtime.createBuild({ scheme: "App", delivery: "quick-tunnel" })).delivery, "quick-tunnel");
  const automatic = { ...build("automatic"), delivery: { mode: "managed-tunnel" } };
  const ready = await runtime.prepareDelivery(automatic);
  assert.equal(ready.state, "ready");
  assert.equal(ready.remoteBaseUrl, "https://install-one.example.test");
  assert.equal(ready.delivery.mode, "managed-tunnel");
  assert.equal(ready.delivery.provider, "cloudflare-managed-tunnel");
  assert.equal((await runtime.prepareDelivery(build("explicit"))).delivery.mode, "quick-tunnel");
  assert.equal(options[0].managed, true);
  assert.equal(options[1].managed, undefined);
});

test("managed delivery recovers a saved IPA after throttling without rebuilding", async () => {
  let now = Date.parse(FIXED_NOW);
  let attempts = 0;
  let compilations = 0;
  const { deps, delivery, builds } = harness({
    pathExists: (path) => path === "/fixture/App.ipa",
    runBuild: async () => { compilations++; },
  });
  deps.clock.now = () => new Date(now);
  delivery.managedDeliveryEnabled = () => true;
  const ensure = delivery.ensure;
  delivery.ensure = async () => {
    if (++attempts === 1) throw managedDeliveryError({ retryAfter: 90 });
    return { ...(await ensure()), publicBaseUrl: "https://install-one.example.test",
      expiresAt: "2026-08-11T01:00:00.000Z" };
  };
  const pending = { ...build("pending"), delivery: { mode: "managed-tunnel" }, artifacts: { ipaPath: "/fixture/App.ipa" } };
  builds.push(pending);
  const runtime = createDeviceBuildRuntimeController(deps);
  await runtime.runCliBuild(pending);
  assert.equal(pending.state, "ready");
  assert.equal(pending.remoteBaseUrl, undefined);
  await runtime.scheduleDeliveryCleanup();
  assert.equal(attempts, 1);
  now += 90_001;
  await runtime.scheduleDeliveryCleanup();
  assert.equal(pending.remoteBaseUrl, "https://install-one.example.test");
  assert.equal(compilations, 1);
});

test("prepareDelivery releases a started generation when cancellation wins after ensure", async () => {
  let cancelled = false;
  const { deps, stopped } = harness({
    pathExists: () => cancelled,
    delivery: {
      async ensure() {
        cancelled = true;
        return {
          generation: "generation-cancelled",
          provider: "cloudflare-quick-tunnel",
          publicBaseUrl: "https://cancelled.trycloudflare.com",
          expiresAt: "2026-08-10T23:00:00.000Z",
        };
      },
      stopGeneration(generation, options) {
        stopped.push([generation, options.referenceID]);
        return true;
      },
      statuses: () => [],
    },
  });
  const runtime = createDeviceBuildRuntimeController(deps);
  await assert.rejects(runtime.prepareDelivery(build("cancelled")), /cancelled while delivery was starting/);
  assert.deepEqual(stopped, [["generation-cancelled", "build:cancelled"]]);
});

test("managed starts coalesce by build ID and keep detached failure semantics", async () => {
  let runs = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { deps } = harness({
    async runBuild() {
      runs += 1;
      await gate;
    },
  });
  const runtime = createDeviceBuildRuntimeController(deps);
  const value = build("shared");
  const first = runtime.startBuild(value);
  const second = runtime.startBuild(value);
  await Promise.resolve();
  assert.equal(runs, 1);
  assert.strictEqual(first, second);
  assert.equal(runtime.activeTasks().length, 1);
  release();
  await first;
  assert.equal(runtime.activeTasks().length, 0);
  assert.equal(value.state, "ready");
  assert.ok(value.logs.includes("Install link is ready."));
});

test("managed cancellation records interruption while the detached start resolves", async () => {
  const cancellation = Object.assign(new Error("cancelled"), { code: "SWIFT_SIM_BUILD_CANCELLED" });
  const { deps, saved } = harness({
    async runBuild() { throw cancellation; },
  });
  const runtime = createDeviceBuildRuntimeController(deps);
  const value = build("interrupted");
  await runtime.startBuild(value);
  assert.equal(value.state, "failed");
  assert.ok(value.logs.includes("Build was interrupted before completion."));
  assert.ok(saved.some((entry) => entry.id === "interrupted" && entry.state === "failed"));
});

test("CLI build owns temporary signal listeners and always detaches them", async () => {
  const { deps, signals } = harness();
  const runtime = createDeviceBuildRuntimeController(deps);
  await runtime.runCliBuild(build("cli"));
  assert.deepEqual(signals.map(([kind, signal]) => [kind, signal]), [
    ["once", "SIGTERM"],
    ["once", "SIGINT"],
    ["off", "SIGTERM"],
    ["off", "SIGINT"],
  ]);
  assert.strictEqual(signals[0][2], signals[2][2]);
  assert.strictEqual(signals[1][2], signals[3][2]);
});

test("CLI resume publishes delivery only after finishing the preserved build and never starts a new build", async () => {
  const events = [];
  const h = harness({
    async runBuild() { throw new Error("A resume must not build again"); },
    async resumeBuild(value, options) {
      events.push("resume");
      assert.equal(options.readCurrent(), value);
      assert.equal("nextBuildNumber" in options, false);
      value.state = "ready";
      options.save(value);
    },
  });
  const value = { ...build("resume-me"), state: "failed" }; h.builds.push(value);
  const ensure = h.delivery.ensure;
  h.delivery.ensure = async (...args) => { events.push("delivery"); return ensure(...args); };
  const runtime = createDeviceBuildRuntimeController(h.deps);
  const result = await runtime.resumeCliBuild(value.id);
  assert.equal(result.id, value.id);
  assert.equal(result.state, "ready");
  assert.deepEqual(events, ["resume", "delivery"]);
  assert.equal(h.builds.length, 1);
  assert.equal(runtime.activeTasks().length, 0);
  assert.deepEqual(h.signals.map(([kind]) => kind), ["once", "once", "off", "off"]);
});

test("resume rejection and stale admission do not publish delivery or overwrite a newer build", async () => {
  let deliveryCalls = 0;
  const h = harness({
    async resumeBuild() { throw Object.assign(new Error("A newer process finished this build"), { code: "BUILD_RESUME_STATE_CHANGED", preserveBuildState: true }); },
  });
  h.delivery.ensure = async () => { deliveryCalls++; throw new Error("Unexpected delivery"); };
  const value = { ...build("stale-resume"), state: "failed" }; h.builds.push(value);
  const runtime = createDeviceBuildRuntimeController(h.deps);
  await assert.rejects(runtime.resumeCliBuild(value.id), { code: "BUILD_RESUME_STATE_CHANGED" });
  assert.equal(h.saved.length, 0); assert.equal(deliveryCalls, 0);
  value.state = "ready";
  await assert.rejects(runtime.resumeCliBuild(value.id), /Only a failed/);
  await assert.rejects(runtime.resumeCliBuild("missing"), /Unknown/);
  assert.equal(h.saved.length, 0);
});

test("a failed resumed registration stays failed and cannot become a ready delivery", async () => {
  const failure = Object.assign(new Error("Compilation receipt pending"), { code: "LIVE_REGISTRATION_PENDING" });
  const h = harness({ async resumeBuild() { throw failure; } });
  h.delivery.ensure = async () => { throw new Error("Must not publish"); };
  const value = { ...build("resume-failed"), state: "failed" }; h.builds.push(value);
  const runtime = createDeviceBuildRuntimeController(h.deps);
  await assert.rejects(runtime.resumeCliBuild(value.id), failure);
  assert.equal(value.state, "failed");
  assert.ok(h.saved.every((item) => item.state === "failed"));
});

test("one controller cannot admit concurrent resumes of the same build", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = harness({ async resumeBuild(value) { await gate; value.state = "ready"; } });
  const value = { ...build("resume-concurrent"), state: "failed" }; h.builds.push(value);
  const runtime = createDeviceBuildRuntimeController(h.deps);
  const first = runtime.resumeCliBuild(value.id);
  await assert.rejects(runtime.resumeCliBuild(value.id), /active task/);
  release(); await first;
});

test("delivery cleanup uses the injected clock, skips future jobs, and records outcomes", async () => {
  let releases = 0;
  const { deps, cleanupJobs, saved } = harness({
    delivery: {
      async ensure() { throw new Error("not used"); },
      stopGeneration() {
        releases += 1;
        if (releases === 1) return true;
        return false;
      },
      statuses: () => [],
    },
  });
  cleanupJobs.push(
    { id: "future", generation: "g-future", referenceID: "r-future", nextAttemptAt: "2026-08-10T22:01:00.000Z" },
    { id: "ready", generation: "g-ready", referenceID: "r-ready", nextAttemptAt: "2026-08-10T21:59:00.000Z" },
    { id: "retry", generation: "g-retry", referenceID: "r-retry", createdAt: "2026-08-10T21:00:00.000Z" },
  );
  const runtime = createDeviceBuildRuntimeController(deps);
  await runtime.drainDeliveryReferences();
  assert.equal(releases, 2);
  assert.ok(saved.some((entry) => entry.complete === "ready"));
  assert.ok(saved.some((entry) => entry.failed === "retry"));
});

test("recovery cancels active builds, cleans matching delivery references, and persists failure", async () => {
  const { deps, builds, cancelled, stopped, saved } = harness({
    delivery: {
      async ensure() { throw new Error("not used"); },
      stopGeneration(generation, options) {
        stopped.push([generation, options.referenceID]);
        return true;
      },
      statuses: () => [{ generation: "generation-1", references: ["build:recover", "renewal:lease-1", "other"] }],
    },
  });
  const value = { ...build("recover"), state: "building", pendingRenewal: { id: "lease-1" } };
  builds.push(value);
  const runtime = createDeviceBuildRuntimeController(deps);
  await runtime.recoverInterruptedBuilds();
  assert.deepEqual(cancelled, [["recover", "Recovering an interrupted Swift Sim helper run."]]);
  assert.deepEqual(stopped, [
    ["generation-1", "build:recover"],
    ["generation-1", "renewal:lease-1"],
  ]);
  assert.equal(value.state, "failed");
  assert.ok(value.logs[0].startsWith("A previous helper run ended during this build."));
  assert.ok(saved.some((entry) => entry.id === "recover" && entry.state === "failed"));
});


test("successful builds run retention after ready delivery and retention failure is nonfatal", async () => {
  const retained = [];
  const diagnostics = [];
  const { deps } = harness({
    artifactRetention: {
      async afterTerminalBuild(value) {
        retained.push(value.state);
        await Promise.resolve();
        throw new Error("simulated retention failure");
      },
    },
    reportRetentionError: (message) => diagnostics.push(message),
  });
  const runtime = createDeviceBuildRuntimeController(deps);
  const value = build("retained-ready");

  await runtime.runCliBuild(value);

  assert.equal(value.state, "ready");
  assert.deepEqual(retained, ["ready"]);
  assert.deepEqual(diagnostics, [
    "Device-build artifact retention failed; build metadata and install state were preserved.",
  ]);
});

test("failed and recovered builds hand terminal artifacts to retention", async () => {
  const retained = [];
  const { deps, builds } = harness({
    artifactRetention: {
      afterTerminalBuild(value) {
        retained.push([value.id, value.state]);
      },
    },
    async runBuild(value) {
      value.state = "failed";
      throw new Error("build failed");
    },
  });
  const runtime = createDeviceBuildRuntimeController(deps);
  await assert.rejects(runtime.runCliBuild(build("failed-build")), /build failed/);

  const recovered = { ...build("recovered-build"), state: "building" };
  builds.push(recovered);
  await runtime.recoverInterruptedBuilds();

  assert.deepEqual(retained, [
    ["failed-build", "failed"],
    ["recovered-build", "failed"],
  ]);
});

test("an arbitrary run failure cannot leave an active build after its task has ended", async () => {
  const diagnostics = [];
  const original = Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
  const { deps, saved } = harness({
    async runBuild(value, options) {
      value.state = "building";
      options.save(value);
      throw original;
    },
    artifactRetention: { afterTerminalBuild() { throw new Error("ENOSPC during retention"); } },
    reportRetentionError: (message) => diagnostics.push(message),
  });
  const runtime = createDeviceBuildRuntimeController(deps);
  const value = build("failed-active");
  await runtime.startBuild(value);
  assert.equal(value.state, "failed");
  assert.equal(saved.at(-1).state, "failed");
  assert.equal(runtime.activeTasks().length, 0);
  assert.equal(runtime.pendingTerminalFailures().length, 0);
  assert.equal(original.code, "BUILD_STORAGE_INSUFFICIENT");
  assert.equal(diagnostics.length, 1);
});

test("terminal metadata retries after ENOSPC without rebuilding or reporting the stale record active", async () => {
  let unavailable = true; let runs = 0;
  const diagnostics = [];
  const signingFailure = new Error("Command CodeSign failed");
  const { deps, store } = harness({
    async runBuild(value, options) {
      runs += 1;
      value.state = "building";
      options.save(value);
      throw signingFailure;
    },
    reportRetentionError: (message) => diagnostics.push(message),
  });
  let durable;
  store.save = (value) => {
    if (value.state === "failed" && unavailable) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    durable = structuredClone(value);
    return value;
  };
  const runtime = createDeviceBuildRuntimeController(deps);
  const value = build("pending-terminal");
  await assert.rejects(runtime.runCliBuild(value), (error) => error === signingFailure && error.code === "SIGNING_FAILED" && error.metadataPersistenceFailed === true);
  assert.equal(durable.state, "building");
  assert.equal(runtime.projectBuildState(durable).state, "failed");
  assert.deepEqual(runtime.pendingTerminalFailures(), [value.id]);
  assert.match(diagnostics[0], /terminal metadata could not be persisted/);
  runtime.flushTerminalBuildFailures();
  assert.deepEqual(runtime.pendingTerminalFailures(), [value.id]);
  unavailable = false;
  await runtime.drainDeliveryReferences();
  assert.equal(durable.state, "failed");
  assert.deepEqual(runtime.pendingTerminalFailures(), []);
  assert.equal(runs, 1);
});

test("a progress save ENOSPC is persisted terminal before retention rather than leaving building state", async () => {
  let startedWorker = false;
  const { deps, store } = harness({
    async runBuild(value, options) {
      value.state = "building";
      options.save(value);
      startedWorker = true;
    },
    artifactRetention: { afterTerminalBuild() { throw new Error("ENOSPC during retention"); } },
  });
  let durable;
  store.save = (value) => {
    if (value.state === "building") throw Object.assign(new Error("progress ENOSPC"), { code: "ENOSPC" });
    durable = structuredClone(value);
    return value;
  };
  const runtime = createDeviceBuildRuntimeController(deps);
  const value = build("progress-save-failure");
  await runtime.startBuild(value);
  assert.equal(startedWorker, false);
  assert.equal(value.state, "failed");
  assert.equal(durable.state, "failed");
  assert.equal(runtime.activeTasks().length, 0);
});

for (const startFails of [false, true]) test(`ready build with stopped helper ${startFails ? "returns a typed notice" : "starts it and publishes"}`, async () => {
  let online = false;
  const calls = [];
  const h = harness({
    announceReadyBuild: id => announceReadyBuild(id, {
      listBuilds: () => h.builds,
      loadPairing: () => ({ token: "fixture", installationID: "fixture-mac" }),
      health: async () => ({ ok: online, failureCode: "HELPER_CONNECTION_REFUSED" }),
      repair: async ({ guard }) => {
        guard();
        assert.ok(h.saved.some(entry => entry.id === id && entry.state === "ready"));
        calls.push("start");
        if (startFails) throw new Error("private diagnostic must not escape");
        online = true;
      },
      publish: async (_pairing, options) => {
        assert.equal(options.reconcile, true);
        calls.push("publish");
        return { installationId: "fixture-mac", events: [{ buildId: id }] };
      },
    }),
  });
  const runtime = createDeviceBuildRuntimeController(h.deps);
  const value = await runtime.createBuild({ scheme: "App" });
  await runtime.runCliBuild(value);
  assert.equal(value.state, "ready");
  assert.deepEqual(calls, startFails ? ["start"] : ["start", "publish"]);
  assert.deepEqual(value.notification, startFails ? NOTIFICATION_UNAVAILABLE : undefined);
  value.signing = {};
  assert.deepEqual(publicDeviceBuild(value).notification, value.notification);
});

test("build logs retain only a safe reason for a failed announcement", async () => {
  const h = harness({ announceReadyBuild: async () => {
    throw Object.assign(new Error("private path and token"), { code: "ANNOUNCE_ACTIVITY_TIMEOUT" });
  } });
  const runtime = createDeviceBuildRuntimeController(h.deps);
  const build = await runtime.createBuild({ scheme: "App" });
  const finished = await runtime.runCliBuild(build);
  assert.equal(finished.state, "ready");
  assert.deepEqual(finished.notification, NOTIFICATION_UNAVAILABLE);
  assert.match(finished.logs.join("\n"), /ANNOUNCE_ACTIVITY_TIMEOUT/);
  assert.doesNotMatch(finished.logs.join("\n"), /private path and token/);
});

test("announcement refuses an incompatible helper, another active build or an unconfirmed publication", async () => {
  const input = {
    listBuilds: () => [],
    loadPairing: () => ({ token: "fixture", installationID: "fixture-mac" }),
    health: async () => ({ ok: false, failureCode: "HELPER_CONNECTION_REFUSED" }),
    repair: async ({ guard }) => { guard(); },
    publish: async () => ({ installationId: "other-mac", events: [] }),
  };
  await assert.rejects(announceReadyBuild("build", { ...input,
    health: async () => ({ ok: false, failureCode: "HELPER_VERSION_MISMATCH" }),
    repair: () => assert.fail("must not replace a listener"),
  }), /Helper unavailable/);
  await assert.rejects(announceReadyBuild("build", { ...input,
    listBuilds: () => [{ state: "building" }],
  }), /Build active/);
  await assert.rejects(announceReadyBuild("build", { ...input,
    health: async () => ({ ok: true }),
  }), /Announcement unavailable/);
});
