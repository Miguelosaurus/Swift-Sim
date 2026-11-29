import assert from "node:assert/strict";
import test from "node:test";
import { createHelperServiceLifecycle } from "../mac-helper/src/http/helperServiceLifecycle.js";

test("helper service lifecycle preserves private-helper startup order and scheduling", async () => {
  const harness = createHarness();
  const lifecycle = harness.lifecycle();

  await lifecycle.prepare();
  await lifecycle.prepare();
  assert.deepEqual(harness.events, ["recover", "immediate:scheduled"]);
  assert.equal(harness.immediates.length, 1);

  const requestListener = () => {};
  await lifecycle.start(requestListener);

  assert.strictEqual(harness.requestListener, requestListener);
  assert.deepEqual(harness.events.slice(2), [
    "create-server",
    "listen:127.0.0.1:47217",
    "log:swift-sim-helper listening at http://127.0.0.1:47217",
    "log:Expose simulator sessions privately with: tailscale serve 47217",
    "reconcile",
    "interval:15000",
    "interval:30000",
    "interval:3600000",
    "signal:SIGTERM",
    "signal:SIGINT",
  ]);
  assert.deepEqual(
    harness.intervals.map(({ intervalMs }) => intervalMs),
    [15_000, 30_000, 60 * 60 * 1_000],
  );
  assert.equal(harness.intervals[0].unrefCalls, 0);
  assert.equal(harness.intervals[1].unrefCalls, 1);
  assert.equal(harness.intervals[2].unrefCalls, 0);

  harness.immediates[0]();
  assert.equal(harness.cleanupCalls, 1);
  harness.intervals[0].callback();
  harness.intervals[1].callback();
  await Promise.resolve();
  assert.equal(harness.reconcileCalls, 2);
  assert.equal(harness.cleanupCalls, 2);
  assert.equal(typeof harness.signals.SIGTERM, "function");
  assert.equal(typeof harness.signals.SIGINT, "function");
});

test("device-build-only lifecycle skips installation reconciliation but keeps cleanup", async () => {
  const harness = createHarness({ deviceBuildsOnly: true });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare();
  await lifecycle.start(() => {});

  assert.equal(harness.reconcileCalls, 0);
  assert.deepEqual(
    harness.intervals.map(({ intervalMs }) => intervalMs),
    [30_000, 60 * 60 * 1_000],
  );
  assert.deepEqual(harness.logs, [
    "swift-sim-helper listening at http://127.0.0.1:47217",
    "Device-build-only gateway ready.",
  ]);
  assert.equal(harness.intervals[0].unrefCalls, 1);
});

test("private activity worker starts immediately, repeats, and drains before resources close", async () => {
  const activityDrain = deferred();
  let reconciliations = 0;
  let stops = 0;
  const harness = createHarness({
    reconcileActivity: async () => { reconciliations += 1; },
    stopActivity: () => { stops += 1; return activityDrain.promise; },
  });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare();
  await lifecycle.start(() => {});
  assert.equal(reconciliations, 1);
  const timer = harness.intervals.find(({ intervalMs }) => intervalMs === 5_000);
  assert.ok(timer);
  assert.equal(timer.unrefCalls, 1);
  timer.callback();
  await tick();
  assert.equal(reconciliations, 2);

  lifecycle.shutdown();
  lifecycle.shutdown();
  harness.finishServerClose();
  await tick();
  assert.equal(stops, 1);
  assert.ok(harness.clearedIntervals.includes(timer));
  assert.equal(harness.resourceCloseCalls, 0);
  assert.deepEqual(harness.exits, []);
  activityDrain.resolve();
  await tick();
  assert.equal(harness.resourceCloseCalls, 1);
  assert.deepEqual(harness.exits, [0]);
});

test("public build gateway never starts the supplied activity worker", async () => {
  let reconciliations = 0;
  const harness = createHarness({
    deviceBuildsOnly: true,
    reconcileActivity: async () => { reconciliations += 1; },
  });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare();
  await lifecycle.start(() => {});
  for (const timer of harness.intervals) timer.callback();
  await tick();
  assert.equal(reconciliations, 0);
  assert.equal(harness.intervals.some(({ intervalMs }) => intervalMs === 5_000), false);
});

test("activity reconciliation failure is bounded and later turns remain scheduled", async () => {
  let calls = 0;
  const harness = createHarness({
    reconcileActivity: async () => {
      calls += 1;
      throw new Error("private token and source path must not escape");
    },
  });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare();
  await lifecycle.start(() => {});
  await tick();
  harness.intervals.find(({ intervalMs }) => intervalMs === 5_000).callback();
  await tick();
  assert.equal(calls, 2);
  assert.deepEqual(withoutTimestamps(harness.errors), ["Activity reconciliation failed (unexpected error); saved updates are preserved."]);
});

test("repeated reconciliation failures log a safe cause, sparse reminders and the recovery", async () => {
  let failing = true;
  const busy = Object.assign(new Error("locked at /Users/someone/.swift-sim/state.sqlite"), {
    code: "ERR_SQLITE_ERROR",
    errstr: "database is locked",
  });
  const harness = createHarness({
    reconcileActivity: async () => {
      if (failing) throw busy;
    },
  });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare();
  await lifecycle.start(() => {});
  const timer = harness.intervals.find(({ intervalMs }) => intervalMs === 5_000);
  for (let turn = 1; turn < 100; turn += 1) {
    timer.callback();
    await tick();
  }
  failing = false;
  timer.callback();
  await tick();
  timer.callback();
  await tick();
  assert.deepEqual(withoutTimestamps(harness.errors), [
    "Activity reconciliation failed (SQLite: database is locked); saved updates are preserved.",
    "Activity reconciliation failed (SQLite: database is locked, 10 failed attempts so far); saved updates are preserved.",
    "Activity reconciliation failed (SQLite: database is locked, 100 failed attempts so far); saved updates are preserved.",
    "Activity reconciliation recovered after 100 failed attempts.",
  ]);
  assert.ok(harness.errors.every((line) => !line.includes("/Users/")));
});

test("live delivery failures report a changed cause and stay quiet during shutdown", async () => {
  const causes = [
    Object.assign(new Error("x"), { code: "EBUSY" }),
    Object.assign(new Error("x"), { code: "EBUSY" }),
    new TypeError("private detail"),
  ];
  const harness = createHarness({
    reconcileLiveDeliveries: async () => { throw causes.shift() || new Error("late"); },
  });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare();
  await lifecycle.start(() => {});
  const timer = harness.intervals.find(({ intervalMs }) => intervalMs === 1_000);
  await tick();
  for (let turn = 0; turn < 2; turn += 1) {
    timer.callback();
    await tick();
  }
  lifecycle.shutdown();
  timer.callback();
  await tick();
  assert.deepEqual(withoutTimestamps(harness.errors), [
    "Live delivery reconciliation failed (EBUSY); queued intent is preserved.",
    "Live delivery reconciliation failed (TypeError, 3 failed attempts so far); queued intent is preserved.",
  ]);
});

test("reconciliation failures are reported without rejecting service startup", async () => {
  const harness = createHarness({
    reconcileRequestedBuilds: async () => {
      throw new Error("inventory unavailable");
    },
  });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare();
  await lifecycle.start(() => {});
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(harness.errors, [
    "Device installation reconciliation failed: inventory unavailable",
  ]);
});

test("listen failure rejects before timers, signals, or startup logging", async () => {
  const harness = createHarness({ listenError: new Error("address in use") });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare();

  await assert.rejects(lifecycle.start(() => {}), /address in use/);
  assert.equal(harness.intervals.length, 0);
  assert.deepEqual(harness.signals, {});
  assert.deepEqual(harness.logs, []);
  assert.deepEqual(harness.events.slice(2), ["create-server", "listen:127.0.0.1:47217"]);
});

test("shutdown is idempotent, closes resources once, and exits only after server and work drain", async () => {
  const sessionDrain = deferred();
  const buildDrain = deferred();
  const firstBuild = { id: "build-1" };
  const secondBuild = { id: "build-2" };
  const harness = createHarness({
    activeBuildTasks: () => [
      { build: firstBuild, promise: buildDrain.promise },
      { build: secondBuild, promise: Promise.resolve("done") },
    ],
    sessions: [{ id: "session-1" }],
    stopSession: () => sessionDrain.promise,
  });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare();
  await lifecycle.start(() => {});

  const liveSocket = harness.connectSocket();
  const closedSocket = harness.connectSocket();
  closedSocket.close();

  harness.signals.SIGTERM();
  harness.signals.SIGINT();

  assert.deepEqual(harness.cancellations, [
    [firstBuild, "Swift Sim helper is shutting down."],
    [secondBuild, "Swift Sim helper is shutting down."],
  ]);
  assert.equal(harness.closeIdleCalls, 1);
  assert.equal(harness.serverCloseCalls, 1);
  assert.deepEqual(
    harness.clearedIntervals.map((timer) => timer.intervalMs),
    [15_000, 30_000, 60 * 60 * 1_000],
  );
  assert.deepEqual(harness.stopSessionCalls, ["session-1"]);
  assert.deepEqual(
    harness.timeouts.map(({ delayMs }) => delayMs),
    [1_000, 8_000],
  );
  assert.deepEqual(
    harness.timeouts.map(({ unrefCalls }) => unrefCalls),
    [1, 1],
  );
  assert.deepEqual(harness.exits, []);
  assert.equal(harness.resourceCloseCalls, 0);

  harness.finishServerClose();
  await Promise.resolve();
  assert.deepEqual(harness.exits, []);
  assert.equal(harness.resourceCloseCalls, 0);

  harness.timeouts[0].callback();
  assert.equal(liveSocket.destroyCalls, 1);
  assert.equal(closedSocket.destroyCalls, 0);
  assert.equal(harness.closeAllCalls, 1);

  sessionDrain.resolve();
  buildDrain.resolve();
  await tick();
  assert.equal(harness.resourceCloseCalls, 1);
  assert.deepEqual(harness.exits, [0]);
});

test("resource-close failure is generic and changes graceful shutdown to nonzero", async () => {
  const harness = createHarness({
    closeResources() {
      throw new Error("private sqlite path");
    },
  });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare();
  await lifecycle.start(() => {});

  lifecycle.shutdown();
  harness.finishServerClose();
  await tick();

  assert.equal(harness.resourceCloseCalls, 1);
  assert.deepEqual(harness.errors, ["Helper resource close failed."]);
  assert.deepEqual(harness.exits, [1]);
});

test("shutdown force timer preserves nonzero exit when work does not drain", async () => {
  const never = deferred();
  const harness = createHarness({
    activeBuildTasks: () => [{ build: { id: "slow" }, promise: never.promise }],
  });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare();
  await lifecycle.start(() => {});
  lifecycle.shutdown();
  harness.finishServerClose();
  await Promise.resolve();

  assert.deepEqual(harness.exits, []);
  harness.timeouts.find(({ delayMs }) => delayMs === 8_000).callback();
  assert.deepEqual(harness.exits, [1]);
  assert.equal(harness.resourceCloseCalls, 0);
});

test("lifecycle enforces preparation and one start", async () => {
  const harness = createHarness();
  const lifecycle = harness.lifecycle();

  await assert.rejects(lifecycle.start(() => {}), /must be prepared/);
  await lifecycle.prepare();
  await assert.rejects(lifecycle.start(null), /request listener/);

  const fresh = harness.lifecycle();
  await fresh.prepare();
  await fresh.start(() => {});
  await assert.rejects(fresh.start(() => {}), /already started/);
});

test("live wake storms coalesce without blocking the separate notification timer", async () => {
  const busy = deferred(); let calls = 0, notifications = 0, heartbeats = 0, wake, closes = 0;
  const harness = createHarness({ reconcileLiveDeliveries: async () => { calls++; if (calls === 1) await busy.promise; },
    watchLiveDeliveries(callback) { wake = callback; return { refresh() {}, close() { closes++; } }; },
    reconcileActivity: async () => { notifications++; }, refreshLiveHeartbeat: async () => { heartbeats++; } });
  const lifecycle = harness.lifecycle(); await lifecycle.prepare(); await lifecycle.start(() => {}); await tick();
  assert.equal(calls, 1); assert.equal(notifications, 1);
  const initialImmediates = harness.immediates.length;
  for (let i = 0; i < 1000; i++) wake();
  assert.equal(harness.immediates.length, initialImmediates);
  const notificationTimer = harness.intervals.find(timer => timer.intervalMs === 5000);
  notificationTimer.callback(); await tick(); assert.equal(notifications, 2); assert.equal(calls, 1);
  harness.intervals.find(timer => timer.intervalMs === 1000).callback();
  assert.equal(heartbeats, 1); assert.equal(calls, 1);
  busy.resolve(); await tick(); assert.equal(harness.immediates.length, initialImmediates + 1);
  for (let i = 0; i < 1000; i++) wake();
  assert.equal(harness.immediates.length, initialImmediates + 1);
  harness.immediates.at(-1)(); await tick(); assert.equal(calls, 2);
  assert(harness.intervals.some(timer => timer.intervalMs === 1000));
  lifecycle.shutdown(); assert.equal(closes, 1);
  wake(); await tick(); assert.equal(calls, 2);
});

test("gateway mode never attaches a live journal subscription", async () => {
  let watched = 0;
  const harness = createHarness({ deviceBuildsOnly: true, reconcileLiveDeliveries: async () => {},
    watchLiveDeliveries() { watched++; return { refresh() {}, close() {} }; } });
  const lifecycle = harness.lifecycle(); await lifecycle.prepare(); await lifecycle.start(() => {});
  assert.equal(watched, 0);
});

test("publication during preparation schedules application without a timer tick", async () => {
  let wake; const phases = [];
  const harness = createHarness({ watchLiveDeliveries(callback) { wake = callback; return { refresh() {}, close() {} }; },
    reconcileLiveDeliveries: async () => { phases.push(phases.length ? "apply" : "prepare"); if (phases.length === 1) wake(); } });
  const lifecycle = harness.lifecycle(); await lifecycle.prepare(); await lifecycle.start(() => {}); await tick();
  assert.deepEqual(phases, ["prepare"]);
  assert.equal(harness.immediates.length, 2, "one cleanup plus one live continuation");
  harness.immediates[1](); await tick();
  assert.deepEqual(phases, ["prepare", "apply"]); assert.equal(harness.immediates.length, 2);
  lifecycle.shutdown();
});

test("subscription failure preserves startup and the existing one-second fallback", async () => {
  let calls = 0;
  const harness = createHarness({ reconcileLiveDeliveries: async () => { calls++; }, watchLiveDeliveries() { throw Error("unsupported watch"); } });
  const lifecycle = harness.lifecycle(); await lifecycle.prepare(); await lifecycle.start(() => {}); await tick();
  assert.equal(calls, 1); assert.deepEqual(harness.errors, []);
  harness.intervals.find(timer => timer.intervalMs === 1000).callback(); await tick(); assert.equal(calls, 2);
  lifecycle.shutdown();
});

test("a foreground rejection cannot turn journal wake hints into a rapid retry loop", async () => {
  let wake, calls = 0;
  const harness = createHarness({ watchLiveDeliveries(callback) { wake = callback; return { refresh() {}, close() {} }; },
    reconcileLiveDeliveries: async () => { calls++; wake(); return { processed: true, retryDeferred: true }; } });
  const lifecycle = harness.lifecycle(); await lifecycle.prepare(); await lifecycle.start(() => {}); await tick();
  assert.equal(calls, 1);
  assert.equal(harness.immediates.length, 1, "only startup cleanup, no readiness retry");
  for (let i = 0; i < 1000; i++) wake();
  assert.equal(harness.immediates.length, 1);
  harness.intervals.find(timer => timer.intervalMs === 1000).callback(); await tick();
  assert.equal(calls, 2); assert.equal(harness.immediates.length, 1);
  lifecycle.shutdown();
});

function createHarness({
  deviceBuildsOnly = false,
  listenError = null,
  reconcileRequestedBuilds = null,
  reconcileActivity = undefined,
  stopActivity = undefined,
  reconcileLiveDeliveries = undefined,
  refreshLiveHeartbeat = undefined,
  watchLiveDeliveries = undefined,
  stopLiveDeliveries = undefined,
  activeBuildTasks = () => [],
  sessions = [],
  stopSession = async () => {},
  closeResources = null,
} = {}) {
  const events = [];
  const logs = [];
  const errors = [];
  const immediates = [];
  const intervals = [];
  const timeouts = [];
  const clearedIntervals = [];
  const signals = {};
  const exits = [];
  const cancellations = [];
  const stopSessionCalls = [];
  let cleanupCalls = 0;
  let reconcileCalls = 0;
  let closeIdleCalls = 0;
  let closeAllCalls = 0;
  let serverCloseCalls = 0;
  let resourceCloseCalls = 0;
  let requestListener;
  let connectionListener;
  let listenErrorListener;
  let serverCloseListener;

  const server = {
    on(event, listener) {
      assert.equal(event, "connection");
      connectionListener = listener;
    },
    once(event, listener) {
      assert.equal(event, "error");
      listenErrorListener = listener;
    },
    off(event, listener) {
      assert.equal(event, "error");
      assert.strictEqual(listener, listenErrorListener);
      listenErrorListener = null;
    },
    listen(port, host, listener) {
      events.push(`listen:${host}:${port}`);
      if (listenError) {
        const errorListener = listenErrorListener;
        listenErrorListener = null;
        errorListener(listenError);
        return;
      }
      listener();
    },
    close(listener) {
      serverCloseCalls += 1;
      serverCloseListener = listener;
    },
    closeIdleConnections() {
      closeIdleCalls += 1;
    },
    closeAllConnections() {
      closeAllCalls += 1;
    },
  };

  const runtime = {
    scheduleImmediate(callback) {
      events.push("immediate:scheduled");
      immediates.push(callback);
      return {};
    },
    scheduleInterval(callback, intervalMs) {
      events.push(`interval:${intervalMs}`);
      const timer = timerHandle({ callback, intervalMs });
      intervals.push(timer);
      return timer;
    },
    clearInterval(timer) {
      clearedIntervals.push(timer);
    },
    scheduleTimeout(callback, delayMs) {
      const timer = timerHandle({ callback, delayMs });
      timeouts.push(timer);
      return timer;
    },
    onceSignal(signal, listener) {
      events.push(`signal:${signal}`);
      signals[signal] = listener;
    },
    exit(code) {
      exits.push(code);
    },
  };

  const harness = {
    lifecycle() {
      return createHelperServiceLifecycle({
        createServer(listener) {
          events.push("create-server");
          requestListener = listener;
          return server;
        },
        host: "127.0.0.1",
        port: 47217,
        deviceBuildsOnly,
        async recoverInterruptedBuilds() {
          events.push("recover");
        },
        scheduleDeliveryCleanup() {
          cleanupCalls += 1;
        },
        reconcileRequestedBuilds:
          reconcileRequestedBuilds ||
          (async () => {
            reconcileCalls += 1;
            events.push("reconcile");
          }),
        reconcileActivity,
        stopActivity,
        reconcileLiveDeliveries,
        refreshLiveHeartbeat,
        watchLiveDeliveries,
        stopLiveDeliveries,
        activeBuildTasks,
        cancelBuild(build, reason) {
          cancellations.push([build, reason]);
        },
        listSessions() {
          return sessions;
        },
        async stopSession(sessionID) {
          stopSessionCalls.push(sessionID);
          return stopSession(sessionID);
        },
        closeResources() {
          resourceCloseCalls += 1;
          return closeResources?.();
        },
        log(message) {
          logs.push(message);
          events.push(`log:${message}`);
        },
        reportError(message) {
          errors.push(message);
        },
        runtime,
      });
    },
    events,
    logs,
    errors,
    immediates,
    intervals,
    timeouts,
    clearedIntervals,
    signals,
    exits,
    cancellations,
    stopSessionCalls,
    get cleanupCalls() {
      return cleanupCalls;
    },
    get reconcileCalls() {
      return reconcileCalls;
    },
    get closeIdleCalls() {
      return closeIdleCalls;
    },
    get closeAllCalls() {
      return closeAllCalls;
    },
    get serverCloseCalls() {
      return serverCloseCalls;
    },
    get resourceCloseCalls() {
      return resourceCloseCalls;
    },
    get requestListener() {
      return requestListener;
    },
    finishServerClose() {
      assert.ok(serverCloseListener);
      const listener = serverCloseListener;
      serverCloseListener = null;
      listener();
    },
    connectSocket() {
      assert.ok(connectionListener);
      const socket = fakeSocket();
      connectionListener(socket);
      return socket;
    },
  };
  return harness;
}

function timerHandle(fields) {
  return {
    ...fields,
    unrefCalls: 0,
    unref() {
      this.unrefCalls += 1;
    },
  };
}

function fakeSocket() {
  let closeListener;
  return {
    destroyCalls: 0,
    once(event, listener) {
      assert.equal(event, "close");
      closeListener = listener;
    },
    destroy() {
      this.destroyCalls += 1;
    },
    close() {
      assert.ok(closeListener);
      const listener = closeListener;
      closeListener = null;
      listener();
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function withoutTimestamps(lines) {
  return lines.map(line => {
    assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /);
    assert.ok(Number.isFinite(Date.parse(line.slice(0, 24))));
    return line.slice(25);
  });
}

for (const lane of ["activity", "live"]) test(`${lane} logs timestamped redacted causes once per change`, async () => {
  let failure = Object.assign(new Error("Bearer fixture-secret on fixture.invalid:12345 /Users/fixture"), {
    code: "ERR_SQLITE_ERROR", errstr: "fixture secret hostname",
  });
  const reconcile = async () => { throw failure; };
  const harness = createHarness(lane === "activity" ? { reconcileActivity: reconcile } : { reconcileLiveDeliveries: reconcile });
  const lifecycle = harness.lifecycle();
  await lifecycle.prepare(); await lifecycle.start(() => {}); await tick();
  const timer = harness.intervals.find(({ intervalMs }) => intervalMs === (lane === "activity" ? 5000 : 1000));
  timer.callback(); await tick();
  assert.equal(harness.errors.length, 1);
  assert.match(withoutTimestamps(harness.errors)[0], /failed \(ERR_SQLITE_ERROR\)/);
  failure = Object.assign(new Error("fixture-secret"), { code: "ENOSPC" });
  timer.callback(); await tick();
  assert.equal(harness.errors.length, 2);
  assert.match(withoutTimestamps(harness.errors)[1], /failed \(ENOSPC, 3 failed attempts/);
  assert.doesNotMatch(harness.errors.join("\n"), /fixture|Bearer|12345|Users/);
});
