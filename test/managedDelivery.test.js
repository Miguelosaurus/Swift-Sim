import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createManagedDeliveryBroker } from "../mac-helper/managed-delivery/broker.js";
import { cloudflareManagedTunnels } from "../mac-helper/managed-delivery/cloudflare.js";
import { connectManagedDelivery, importManagedDeliveryEnrollment } from "../mac-helper/src/managedDeliveryClient.js";
import { addDeliveryGenerationReference, publishDeliveryGenerationState } from "../mac-helper/src/deviceDeliveryState.js";
import { DeviceDeliveryAdapter } from "../mac-helper/src/deviceDelivery.js";
import { NodeAtomicFileStore } from "../mac-helper/src/infrastructure/nodeAtomicFileStore.js";

const ADMIN = "a".repeat(43);
const FIRST = "b".repeat(43);
const OTHER = "c".repeat(43);
const TUNNEL = "eb4dc845-cec6-4e07-9f26-4ff18ace3ee3";
const TOKEN = "connector-fixture-token123456";
const DAY = 86_400_000;

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "swift-sim-managed-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function providerFixture() {
  const calls = [];
  return {
    calls,
    hostname: id => `install-${id}.example.test`,
    async provision(name, hostname) { calls.push(["provision", name, hostname]); return TUNNEL; },
    async token(id) { calls.push(["token", id]); return TOKEN; },
    async retire(name, hostname, id) { calls.push(["retire", name, hostname, id]); return true; },
  };
}

function request(broker, path, credential, payload = null, method = "POST") {
  return broker.execute({ method, path, authorization: `Bearer ${credential}`, payload });
}

test("broker binds an invitation once and reuses one named tunnel across restarts", async t => {
  const databasePath = join(temp(t), "broker.sqlite");
  const provider = providerFixture();
  const options = { provider, databasePath, adminToken: ADMIN, publicOrigin: "https://broker.example.test" };
  let broker = createManagedDeliveryBroker(options);
  t.after(() => broker.close());
  assert.equal((await request(broker, "/admin/enrollments", FIRST)).status, 401);
  assert.equal((await request(broker, "/v1/tunnel", OTHER)).status, 401);
  const invite = (await request(broker, "/admin/enrollments", ADMIN)).body;
  assert.equal(provider.calls.length, 0);
  const original = await request(broker, "/v1/tunnel", FIRST, { enrollmentToken: invite.enrollmentToken });
  assert.equal(original.status, 200);
  assert.equal(original.body.connectorToken, TOKEN);
  assert.equal((await request(broker, "/v1/tunnel", OTHER, { enrollmentToken: invite.enrollmentToken })).status, 401);
  broker.close();
  broker = createManagedDeliveryBroker(options);
  const reused = await request(broker, "/v1/tunnel", FIRST, { tunnelID: TUNNEL });
  assert.deepEqual(reused.body, { baseURL: original.body.baseURL, tunnelID: TUNNEL });
  assert.deepEqual(provider.calls.map(call => call[0]), ["provision", "token"]);
});

test("broker honors provider backoff, reserves capacity, and retires stale tunnels", async t => {
  const provider = providerFixture();
  const provision = provider.provision;
  let attempts = 0;
  provider.provision = async (...input) => {
    if (++attempts === 1) throw Object.assign(new Error("throttled"), { retryAfter: 120 });
    return provision(...input);
  };
  let now = DAY;
  const broker = createManagedDeliveryBroker({
    provider, databasePath: join(temp(t), "broker.sqlite"), adminToken: ADMIN,
    publicOrigin: "https://broker.example.test", maxTunnels: 1, now: () => now,
  });
  t.after(() => broker.close());
  const first = (await request(broker, "/admin/enrollments", ADMIN)).body;
  const second = (await request(broker, "/admin/enrollments", ADMIN)).body;
  const outage = await request(broker, "/v1/tunnel", FIRST, { enrollmentToken: first.enrollmentToken });
  assert.equal(outage.retryAfter, 120);
  assert.equal((await request(broker, "/v1/tunnel", OTHER, { enrollmentToken: second.enrollmentToken })).status, 503);
  assert.equal(attempts, 1);
  now += 120_000;
  const recovered = await request(broker, "/v1/tunnel", FIRST);
  assert.equal(recovered.status, 200);
  assert.equal((await request(broker, "/v1/tunnel", OTHER)).retryAfter, 300);
  assert.deepEqual((await request(broker, "/admin/status", ADMIN, null, "GET")).body, { used: 1, limit: 1 });
  now += 31 * DAY;
  await broker.sweep();
  assert.equal(provider.calls.at(-1)[0], "retire");
  assert.equal((await request(broker, "/admin/status", ADMIN, null, "GET")).body.used, 0);
  assert.equal((await request(broker, "/v1/tunnel", FIRST)).body.baseURL, recovered.body.baseURL);
});

test("Cloudflare provisioning recovers a named tunnel and configures an install-only loopback origin", async () => {
  const seen = [];
  const hostname = "install-one.example.test";
  const connector = cloudflareManagedTunnels({
    accountID: "a".repeat(32), zoneID: "b".repeat(32), domain: "example.test", apiToken: "test-token",
    async fetchImpl(input, init) {
      const path = new URL(input);
      const body = init.body ? JSON.parse(init.body) : null;
      seen.push([init.method, path, body]);
      const results = init.method !== "GET" ? {}
        : path.pathname.endsWith("/cfd_tunnel") ? [{ name: "fixture", id: TUNNEL, status: "down" }] : [];
      return Response.json({ success: true, result: results });
    },
  });
  assert.equal(await connector.provision("fixture", hostname), TUNNEL);
  assert.equal(seen.some(([method, url]) => method === "POST" && url.pathname.endsWith("/cfd_tunnel")), false);
  assert.deepEqual(seen.find(([method]) => method === "PUT")[2].config.ingress, [
    { hostname, service: "http://127.0.0.1:47219" }, { service: "http_status:404" },
  ]);
  assert.deepEqual(seen.find(([method]) => method === "POST")[2], {
    type: "CNAME", name: hostname, content: `${TUNNEL}.cfargotunnel.com`, proxied: true, ttl: 1,
  });
});

test("Mac enrollment is private and does not fall back after an authorization rejection", async t => {
  const root = temp(t);
  const invitation = join(root, "invite");
  const enrollment = join(root, "config", "enrollment");
  writeFileSync(invitation, JSON.stringify({
    brokerURL: "https://broker.example.test", enrollmentToken: OTHER,
  }), { mode: 0o600 });
  assert.equal(importManagedDeliveryEnrollment(invitation, enrollment), true);
  assert.equal(importManagedDeliveryEnrollment(invitation, enrollment), false);
  chmodSync(invitation, 0o644);
  assert.throws(() => importManagedDeliveryEnrollment(invitation, enrollment), /private/);
  assert.equal(statSync(enrollment).mode & 0o777, 0o600);
  const baseURL = "https://install-one.example.test";
  const first = await connectManagedDelivery(enrollment, { async fetchImpl(url, init) {
    assert.equal(url, "https://broker.example.test/v1/tunnel");
    assert.equal(init.redirect, "error");
    assert.deepEqual(JSON.parse(init.body), { enrollmentToken: OTHER });
    return Response.json({ baseURL, tunnelID: TUNNEL, connectorToken: TOKEN });
  } });
  assert.equal(first.baseURL, baseURL);
  assert.equal(new NodeAtomicFileStore().readPrivateJSONSync(enrollment).enrollmentToken, undefined);
  const cached = await connectManagedDelivery(enrollment, { async fetchImpl() {
    throw new Error("offline");
  } });
  assert.deepEqual(cached, first);
  await assert.rejects(connectManagedDelivery(enrollment, {
    fetchImpl: async () => new Response(null, { status: 401 }),
  }), error => error.permanent === true);
});

test("a later build extends the same connector without lengthening previously issued links", t => {
  const path = join(temp(t), "generation.json");
  const generation = "fixture";
  const initial = "2026-11-26T23:00:00Z";
  const extended = "2026-11-27T01:00:00Z";
  const state = { generation, status: "ready", publicBaseUrl: "https://install-one.example.test", expiresAt: initial };
  publishDeliveryGenerationState(path, state);
  addDeliveryGenerationReference(path, generation, "build-1");
  const reused = addDeliveryGenerationReference(path, generation, "build-2", { expiresAt: extended });
  assert.equal(reused.expiresAt, extended);
  const reconnect = publishDeliveryGenerationState(path, state);
  assert.equal(reconnect.expiresAt, extended);
  assert.deepEqual(reconnect.references, ["build-1", "build-2"]);
});

test("a fresh invitation replaces an expired one without discarding the installation credential", async t => {
  const root = temp(t);
  const invitation = join(root, "invite");
  const enrollment = join(root, "enrollment");
  const brokerURL = "https://broker.example.test";
  const writeInvitation = token => writeFileSync(invitation, JSON.stringify({
    brokerURL, enrollmentToken: token,
  }), { mode: 0o600 });
  const saved = () => new NodeAtomicFileStore().readPrivateJSONSync(enrollment);
  writeInvitation(FIRST);
  assert.equal(importManagedDeliveryEnrollment(invitation, enrollment), true);
  const originalCredential = saved().installationCredential;
  await assert.rejects(connectManagedDelivery(enrollment, {
    fetchImpl: async () => new Response(null, { status: 401 }),
  }), /Import a fresh managed delivery invitation/);
  writeInvitation(OTHER);
  assert.equal(importManagedDeliveryEnrollment(invitation, enrollment), true);
  assert.equal(saved().installationCredential, originalCredential);
  assert.equal(saved().enrollmentToken, OTHER);
  await connectManagedDelivery(enrollment, {
    fetchImpl: async () => Response.json({ baseURL: "https://install-one.example.test", tunnelID: TUNNEL, connectorToken: TOKEN }),
  });
  writeInvitation(FIRST);
  assert.equal(importManagedDeliveryEnrollment(invitation, enrollment), false);
  assert.equal(saved().connection.tunnelID, TUNNEL);
});

test("a named connector proves the install route and is shared by successive builds", { timeout: 20_000 }, async t => {
  const root = temp(t);
  const enrollment = join(root, "enrollment.json");
  const baseURL = "https://install-one.example.test";
  writeFileSync(enrollment, JSON.stringify({
    brokerURL: "https://broker.example.test", installationCredential: FIRST,
  }), { mode: 0o600 });
  const preload = join(root, "provider.mjs");
  writeFileSync(preload, `
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(input);
      if (url.origin === "https://broker.example.test")
        return Promise.resolve(Response.json({ baseURL: "${baseURL}", tunnelID: "${TUNNEL}", connectorToken: "${TOKEN}" }));
      if (url.origin === "${baseURL}") return originalFetch("http://127.0.0.1:47219" + url.pathname, init);
      return originalFetch(input, init);
    };
  `);
  writeFileSync(join(root, "cloudflared"),
    '#!/bin/sh\n[ "$4" = "--token-file" ] && [ -r "$5" ] || exit 1\ntrap "exit" TERM INT\nwhile :; do sleep 1; done\n', { mode: 0o700 });
  const originalOptions = process.env.NODE_OPTIONS;
  const originalPath = process.env.PATH;
  const originalHome = process.env.HOME;
  const originalFetch = globalThis.fetch;
  const adapter = new DeviceDeliveryAdapter({
    statePath: join(root, "delivery.json"), logPath: join(root, "delivery.log"),
    managedEnrollmentPath: enrollment,
  });
  const stop = async () => {
    const moduleURL = new URL("../mac-helper/src/deviceDelivery.js", import.meta.url).href;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      import { DeviceDeliveryAdapter } from ${JSON.stringify(moduleURL)};
      console.log(new DeviceDeliveryAdapter(JSON.parse(process.argv[1])).stop());
    `, JSON.stringify({ statePath: adapter.statePath, logPath: adapter.logPath, managedEnrollmentPath: enrollment })]);
    return stdout.trim() === "true";
  };
  process.env.HOME = root;
  process.env.PATH = `${root}:${originalPath}`;
  process.env.NODE_OPTIONS = `--import=${preload}`;
  globalThis.fetch = (input, init) => originalFetch(String(input).replace(baseURL, "http://127.0.0.1:47219"), init);
  try {
    const first = await adapter.ensure({ managed: true, ttlMinutes: 5, referenceID: "one" });
    const second = await adapter.ensure({ managed: true, ttlMinutes: 10, referenceID: "two" });
    assert.equal(first.generation, second.generation);
    assert.equal(second.publicBaseUrl, baseURL);
    assert.equal(second.reused, true);
    assert.equal(await adapter.canServeManagedLink(baseURL), true);
    assert.ok(Date.parse(second.expiresAt) > Date.parse(first.expiresAt));
    assert.deepEqual(second.references, ["one", "two"]);
    assert.ok(!JSON.stringify(adapter.statuses()).includes(TOKEN));
    process.kill(-second.tunnelPid, "SIGTERM");
    for (let attempt = 0; attempt < 80; attempt++) {
      const restored = adapter.status();
      if (restored.status === "ready" && restored.tunnelPid !== second.tunnelPid) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const restored = adapter.status();
    assert.notEqual(restored.tunnelPid, second.tunnelPid);
    assert.equal(restored.publicBaseUrl, baseURL);
    assert.equal(restored.expiresAt, second.expiresAt);
    assert.equal(await stop(), true);
    assert.equal(adapter.managedRecoveryAllowed(), false);
    await assert.rejects(adapter.ensure({ managed: true, background: true }), /saved/);
  } finally {
    await stop();
    globalThis.fetch = originalFetch;
    process.env.HOME = originalHome;
    process.env.PATH = originalPath;
    if (originalOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = originalOptions;
  }
});
