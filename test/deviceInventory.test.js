import test from "node:test";
import assert from "node:assert/strict";
import {
  DeviceInventoryAdapter,
  installedAppObservation,
  inventoryDeviceSelector,
  physicalIOSDevices,
  runCommandWithDeadline,
} from "../mac-helper/src/deviceInventory.js";

const devicePayload = {
  result: {
    devices: [
      {
        identifier: "core-device-id",
        deviceProperties: { name: "Miguel's Private iPhone" },
        hardwareProperties: {
          platform: "iOS",
          reality: "physical",
          udid: "private-udid",
          marketingName: "iPhone 16 Pro",
        },
      },
      {
        deviceProperties: { name: "Simulator" },
        hardwareProperties: { platform: "iOS", reality: "simulated", udid: "sim-udid" },
      },
    ],
  },
};

test("library observes external installs and removals without writing a build receipt", async () => {
  let now = Date.parse("2026-11-26T12:00:00Z");
  const phone = {
    ...devicePayload.result.devices[0],
    connectionProperties: { pairingState: "paired", tunnelState: "disconnected" },
  };
  const other = { ...phone, identifier: "offline", connectionProperties: { pairingState: "paired", tunnelState: "unavailable" } };
  const identity = { bundleIdentifier: "com.example.app", teamID: "EXAMPLETEAM" };
  let installed = [{ bundleIdentifier: identity.bundleIdentifier, version: "1.5", bundleVersion: "129" }];
  let appReads = 0;
  const adapter = new DeviceInventoryAdapter({ now: () => now, run: async (args) => {
    if (args[0] === "list") return { result: { devices: [phone, other] } };
    appReads++;
    assert.deepEqual(args, ["device", "info", "apps", "--device", phone.identifier, "--include-default-apps"]);
    return { result: { apps: installed } };
  } });
  const token = "pairing-fixture";
  const selector = await adapter.selectInventoryDevice(phone.identifier, token);
  const observe = () => adapter.observeInstalledApps(selector, token);
  const [first, duplicate] = await Promise.all([observe(), observe()]);
  assert.equal(first, duplicate);
  assert.deepEqual(installedAppObservation(first, identity), {
    state: "installed", version: "1.5", build: "129", observedAt: new Date(now).toISOString(),
  });
  installed = [{ bundleIdentifier: identity.bundleIdentifier, version: "1.6", bundleVersion: "130" }];
  assert.equal(installedAppObservation(await observe(), identity).build, "129");
  now += 15_001;
  assert.equal(installedAppObservation(await observe(), identity).build, "130");
  installed = [];
  now += 15_001;
  assert.deepEqual(installedAppObservation(await observe(), identity), {
    state: "not-installed", observedAt: new Date(now).toISOString(),
  });
  assert.equal(appReads, 3);
});

test("library inventory leaves ambiguous, unreachable and different-team evidence unknown", async () => {
  const phones = ["phone-one", "phone-two"].map(identifier => ({
    ...devicePayload.result.devices[0], identifier,
    connectionProperties: { pairingState: "paired", tunnelState: "connected" },
  }));
  let selected = phones;
  let apps = { result: {} };
  let appReads = 0;
  let now = 0;
  const adapter = new DeviceInventoryAdapter({ now: () => now, run: async (args) => {
    if (args[0] === "list") return { result: { devices: selected } };
    appReads++;
    return apps;
  } });
  assert.equal(await adapter.observeInstalledApps(), null);
  const token = "pairing-fixture";
  const selector = inventoryDeviceSelector(phones[0].hardwareProperties.udid, token);
  assert.equal(await adapter.observeInstalledApps(selector, token), null);
  assert.equal(appReads, 0);
  selected = phones.slice(0, 1);
  now += 15_001;
  assert.equal(await adapter.observeInstalledApps(selector, token), null);
  apps = { result: { apps: [{ bundleIdentifier: "com.example.app", teamIdentifier: "DIFFERENT", version: "1", bundleVersion: "2" }] } };
  now += 15_001;
  assert.equal(installedAppObservation(await adapter.observeInstalledApps(selector, token), {
    bundleIdentifier: "com.example.app", teamID: "EXAMPLETEAM",
  }), null);
});

test("two reachable iPhones get only their own installed version, with no unmatched fallback", async () => {
  const phones = ["iphone-one", "iphone-two"].map((identifier) => ({
    ...devicePayload.result.devices[0], identifier,
    hardwareProperties: { ...devicePayload.result.devices[0].hardwareProperties, udid: `${identifier}-udid` },
    connectionProperties: { pairingState: "paired", tunnelState: "connected" },
  }));
  const appReads = [];
  const adapter = new DeviceInventoryAdapter({ run: async (args) => {
    if (args[0] === "list") return { result: { devices: phones } };
    const device = args[args.indexOf("--device") + 1];
    appReads.push(device);
    return { result: { apps: [{ bundleIdentifier: "com.example.app", version: "1.0",
      bundleVersion: device === phones[0].identifier ? "129" : "130" }] } };
  } });
  const token = "pairing-fixture";
  const first = await adapter.selectInventoryDevice(phones[0].identifier, token);
  const second = await adapter.selectInventoryDevice(phones[1].hardwareProperties.udid, token);
  const [one, two] = await Promise.all([
    adapter.observeInstalledApps(first, token), adapter.observeInstalledApps(second, token),
  ]);
  assert.equal(one.apps[0].bundleVersion, "129");
  assert.equal(two.apps[0].bundleVersion, "130");
  assert.equal(await adapter.observeInstalledApps(first, "different-pairing"), null);
  assert.equal(await adapter.observeInstalledApps(), null);
  assert.deepEqual(appReads.sort(), ["iphone-one", "iphone-two"]);
});

test("physical device parsing excludes simulators and private device names", () => {
  assert.deepEqual(physicalIOSDevices(devicePayload), [
    { name: "iPhone 16 Pro", udid: "private-udid" },
  ]);
  assert.equal(JSON.stringify(physicalIOSDevices(devicePayload)).includes("Miguel"), false);
});

test("verification reports the installed version without returning the UDID or personal name", async () => {
  const adapter = new DeviceInventoryAdapter({
    run: async (args) => args[0] === "list"
      ? devicePayload
      : { result: { apps: [{ version: "1.2", bundleVersion: "7" }] } },
  });
  const result = await adapter.verifyApp("com.example.app", { version: "1.2", build: "7" });
  assert.equal(result.state, "verified");
  assert.deepEqual(result.devices[0], {
    name: "iPhone 16 Pro",
    state: "installed",
    version: "1.2",
    build: "7",
  });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("private-udid"), false);
  assert.equal(serialized.includes("Miguel"), false);
});

test("verification does not confirm a different installed version", async () => {
  const adapter = new DeviceInventoryAdapter({
    run: async (args) => args[0] === "list"
      ? devicePayload
      : { result: { apps: [{ version: "1.1", bundleVersion: "6" }] } },
  });
  const result = await adapter.verifyApp("com.example.app", { version: "1.2", build: "7" });
  assert.equal(result.state, "different-version");
  assert.equal(result.devices[0].state, "different-version");
});

test("identical in-flight verification is coalesced", async () => {
  let resolveInventory;
  let calls = 0;
  const inventoryPromise = new Promise((resolve) => { resolveInventory = resolve; });
  const adapter = new DeviceInventoryAdapter({
    run: async (args) => {
      calls += 1;
      if (args[0] === "list") return inventoryPromise;
      return { result: { apps: [] } };
    },
  });
  const first = adapter.verifyApp("com.example.app");
  const second = adapter.verifyApp("com.example.app");
  assert.equal(calls, 1);
  resolveInventory({ result: { devices: [] } });
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});

test("verification cache never evicts in-flight work under unique-key saturation", async () => {
  const resolvers = [];
  let listCalls = 0;
  const adapter = new DeviceInventoryAdapter({
    run: async (args) => {
      if (args[0] !== "list") return { result: { apps: [] } };
      listCalls += 1;
      return new Promise((resolve) => resolvers.push(resolve));
    },
  });

  const pending = Array.from({ length: 64 }, (_, index) =>
    adapter.verifyApp(`com.example.app${index}`)
  );
  await assert.rejects(
    adapter.verifyApp("com.example.overflow"),
    /verification is busy/i
  );
  const duplicate = adapter.verifyApp("com.example.app0");
  assert.equal(listCalls, 64);
  for (const resolve of resolvers) resolve({ result: { devices: [] } });
  await Promise.all([...pending, duplicate]);
  assert.equal(listCalls, 64);
});

test("failed verification is not cached", async () => {
  let calls = 0;
  const adapter = new DeviceInventoryAdapter({
    run: async () => {
      calls += 1;
      throw new Error("inventory failed");
    },
  });
  await assert.rejects(adapter.verifyApp("com.example.failure"), /inventory failed/);
  await assert.rejects(adapter.verifyApp("com.example.failure"), /inventory failed/);
  assert.equal(calls, 2);
});

test("verification cache evicts settled entries before rejecting new work", async () => {
  let calls = 0;
  const adapter = new DeviceInventoryAdapter({
    run: async () => {
      calls += 1;
      return { result: { devices: [] } };
    },
  });
  for (let index = 0; index < 65; index += 1) {
    await adapter.verifyApp(`com.example.settled${index}`);
  }
  assert.equal(calls, 65);
  assert.equal(adapter.verificationCache.size, 64);
});

test("verification caches successful results only for the configured window", async () => {
  let now = 1_000;
  let calls = 0;
  const adapter = new DeviceInventoryAdapter({
    now: () => now,
    verificationCacheMs: 5_000,
    run: async (args) => {
      calls += 1;
      return args[0] === "list"
        ? devicePayload
        : { result: { apps: [{ version: "1.2", bundleVersion: "7" }] } };
    },
  });

  await adapter.verifyApp("com.example.cached", { version: "1.2", build: "7" });
  await adapter.verifyApp("com.example.cached", { version: "1.2", build: "7" });
  assert.equal(calls, 2);

  now += 5_001;
  await adapter.verifyApp("com.example.cached", { version: "1.2", build: "7" });
  assert.equal(calls, 4);
});

test("device command deadline settles even when the child ignores SIGTERM", async () => {
  const startedAt = Date.now();
  const result = await runCommandWithDeadline(process.execPath, [
    "-e",
    "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
  ], {
    timeoutMs: 75,
    forceKillDelayMs: 50,
  });
  assert.equal(result.code, null);
  assert.equal(result.timedOut, true);
  assert.match(result.stderr, /exceeded its 75ms deadline/);
  assert.ok(Date.now() - startedAt < 2_000);
});

test("device command deadline keeps force-kill cleanup armed after leader exit", async () => {
  const startedAt = Date.now();
  const result = await runCommandWithDeadline(process.execPath, [
    "-e",
    "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)",
  ], {
    timeoutMs: 75,
    forceKillDelayMs: 100,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.code, null);
  assert.equal(result.timedOut, true);
  assert.match(result.stderr, /exceeded its 75ms deadline/);
  assert.ok(elapsed >= 150);
  assert.ok(elapsed < 2_000);
});
