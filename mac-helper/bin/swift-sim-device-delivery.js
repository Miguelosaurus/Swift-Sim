#!/usr/bin/env node
import "../src/lockOwnershipPreload.js";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { parseQuickTunnelUrl } from "../src/deviceDelivery.js";
import { quickTunnelFailure } from "../src/deviceDeliveryCore.js";
import { normalizeDeviceBuildTTLMinutes } from "../src/deviceBuildDefaults.js";
import { mutateDeliveryGenerationState, publishDeliveryGenerationState, readDeliveryGenerationState } from "../src/deviceDeliveryState.js";
import { connectManagedDelivery } from "../src/managedDeliveryClient.js";
import { MANAGED_DELIVERY_PROVIDER, MANAGED_DELIVERY_RETRY, MANAGED_DELIVERY_UNAVAILABLE } from "../src/managedDeliveryProtocol.js";

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const RETAIN_LOG_BYTES = 1024 * 1024;

const { values } = parseArgs({
  options: {
    generation: { type: "string" },
    "state-path": { type: "string" },
    "log-path": { type: "string" },
    "helper-path": { type: "string" },
    "gateway-port": { type: "string" },
    "ttl-minutes": { type: "string" },
    "managed-enrollment": { type: "string" },
  },
});

const generation = required(values.generation, "generation");
const statePath = required(values["state-path"], "state path");
const logPath = required(values["log-path"], "log path");
const helperPath = required(values["helper-path"], "gateway path");
const gatewayPort = Number(values["gateway-port"] || 47218);
const ttlMinutes = normalizeDeviceBuildTTLMinutes(values["ttl-minutes"]);
const managed = values["managed-enrollment"];
const gatewayInstance = managed ? randomUUID() : "";
const provider = managed ? MANAGED_DELIVERY_PROVIDER : "cloudflare-quick-tunnel";
const localBaseUrl = `http://127.0.0.1:${gatewayPort}`;
const createdAt = new Date().toISOString();
let readyAt = "";
let expiresAt = "";
let startupTimeout;
let gateway;
let tunnel;
let tunnelSpec;
const managerIdentity = processIdentity(process.pid, [process.argv[1], "--generation", generation]);
let gatewayIdentity = null;
let tunnelIdentity = null;
let finished = false;
let readyPublished = false;
let expiryTimer;
let combinedOutput = "";
const stopping = new AbortController();

mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
writeState({ status: "starting", publicBaseUrl: "" });
startupTimeout = setTimeout(
  () => fail(managed ? MANAGED_DELIVERY_RETRY : quickTunnelFailure(combinedOutput, "Temporary delivery tunnel did not become ready.")),
  managed ? 60_000 : 45_000
);
process.on("SIGTERM", () => { void shutdown("stopped"); });
process.on("SIGINT", () => { void shutdown("stopped"); });

try {
  gateway = spawn(process.execPath, [
    helperPath,
    "--host", "127.0.0.1",
    "--port", String(gatewayPort),
  ], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, SWIFT_SIM_PUBLIC_GATEWAY: "1", SWIFT_SIM_GATEWAY_INSTANCE: gatewayInstance },
  });
  gatewayIdentity = processIdentity(gateway.pid, [helperPath, "--port", String(gatewayPort)]);
  writeState({ status: "starting", publicBaseUrl: "" });
  pipeLogs(gateway, "gateway");
  gateway.on("exit", (code, signal) => {
    if (!finished) void fail(managed ? MANAGED_DELIVERY_RETRY : `Device delivery gateway exited (${signal || code || "unknown"}).`);
  });
  await waitForHealth(localBaseUrl, 10_000);
  if (!finished) {
    if (managed) await runManagedConnector();
    else startQuickTunnel();
  }
} catch (error) {
  const detail = managed && error?.code !== MANAGED_DELIVERY_UNAVAILABLE
    ? MANAGED_DELIVERY_RETRY : error instanceof Error ? error.message : String(error);
  await fail(detail, error?.retryAfter, error?.permanent ? { permanent: true, enrollmentRequired: error.enrollmentRequired === true } : {});
}

function startQuickTunnel() {
  tunnelSpec = tunnelCommand(localBaseUrl);
  tunnel = spawn(tunnelSpec.executable, tunnelSpec.args, {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  tunnelIdentity = processIdentity(tunnel.pid, tunnelSpec.identityFragments);
  writeState({ status: "starting", publicBaseUrl: "" });
  let publicBaseUrl = "";
  let connected = false;
  const capture = (source, chunk) => {
    const value = chunk.toString("utf8");
    appendLog(`[${source}] ${value}`);
    if (finished) return;
    combinedOutput = `${combinedOutput}${value}`.slice(-40_000);
    publicBaseUrl = publicBaseUrl || parseQuickTunnelUrl(combinedOutput);
    connected = connected || combinedOutput.includes("Registered tunnel connection");
    if (!readyPublished && publicBaseUrl && connected) {
      readyPublished = true;
      readyAt = new Date().toISOString();
      expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
      clearTimeout(startupTimeout);
      writeState({ status: "ready", publicBaseUrl });
      expiryTimer = setTimeout(() => { void shutdown("expired"); }, ttlMinutes * 60 * 1000);
    }
  };
  tunnel.stdout.on("data", (chunk) => capture("tunnel", chunk));
  tunnel.stderr.on("data", (chunk) => capture("tunnel", chunk));
  tunnel.stdin.write("y\n");

  // The final provider error can still be buffered when the process exits.
  tunnel.on("close", (code, signal) => {
    if (!finished) void fail(quickTunnelFailure(
      combinedOutput,
      `Tunnel exited before expiry (${signal ?? code ?? "unknown"}).`,
    ));
  });
}

async function runManagedConnector() {
  let retryDelay = 1000;
  let refreshToken = false;
  while (!finished) {
    let scratch;
    let readyThisTurn = false;
    let providerDelay = 0;
    try {
      const connection = await connectManagedDelivery(managed, { refreshToken });
      if (finished) return;
      scratch = mkdtempSync(join(tmpdir(), "swift-sim-connector-"));
      const tokenPath = join(scratch, "token");
      writeFileSync(tokenPath, connection.connectorToken, { mode: 0o600, flag: "wx" });
      const environment = { ...process.env };
      delete environment.TUNNEL_TOKEN;
      delete environment.TUNNEL_TOKEN_FILE;
      environment.PATH = [environment.PATH, "/opt/homebrew/opt/cloudflared/bin", "/usr/local/opt/cloudflared/bin"]
        .filter(Boolean).join(":");
      tunnel = spawn("cloudflared", ["tunnel", "--no-autoupdate", "run", "--token-file", tokenPath], {
        detached: true,
        stdio: "ignore",
        env: environment,
      });
      let closed = false;
      const exit = new Promise((resolve) => {
        const done = () => { closed = true; resolve(); };
        tunnel.once("close", done);
        tunnel.once("error", done);
      });
      tunnelIdentity = processIdentity(tunnel.pid, ["cloudflared", "--token-file", tokenPath]);
      writeState({ status: "starting", publicBaseUrl: "" });
      const deadline = Date.now() + 15_000;
      while (!finished && !closed && Date.now() < deadline) {
        if (await checkGateway(connection.baseURL)) {
          if (finished || closed) break;
          if (!readyPublished) {
            readyPublished = true;
            readyAt = new Date().toISOString();
            expiresAt = new Date(Date.now() + ttlMinutes * 60_000 + 5_000).toISOString();
            clearTimeout(startupTimeout);
            expiryTimer = setInterval(checkManagedExpiry, 1000);
          }
          writeState({ status: "ready", publicBaseUrl: connection.baseURL });
          retryDelay = 1000;
          readyThisTurn = true;
          await exit;
          break;
        }
        await sleep(250);
      }
      if (!closed && !finished && !await terminateChildProcessGroup(tunnel, 2000))
        throw new Error("Managed connector shutdown could not be confirmed.");
      if (!readyPublished && refreshToken && !finished) throw new Error(MANAGED_DELIVERY_RETRY);
      refreshToken = !readyThisTurn;
    } catch (error) {
      if (!readyPublished || error.permanent) throw error;
      if (!await terminateChildProcessGroup(tunnel, 2000)) throw error;
      providerDelay = (error.retryAfter || 0) * 1000;
    } finally {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
    if (finished) return;
    tunnel = undefined;
    tunnelIdentity = null;
    writeState({ status: "starting", publicBaseUrl: "" });
    try {
      await wait(Math.max(Math.min(retryDelay, 60_000), providerDelay) + Math.random() * 500, undefined, {
        signal: stopping.signal,
      });
    } catch (error) {
      if (!finished) throw error;
    }
    retryDelay *= 2;
  }
}

function checkManagedExpiry() {
  if (finished) return;
  const current = readDeliveryGenerationState(statePath);
  if (!current || Date.parse(current.expiresAt) > Date.now()) return;
  const claimed = mutateDeliveryGenerationState(statePath, generation, (latest) =>
    Date.parse(latest.expiresAt) <= Date.now() ? { ...latest, status: "stopping" } : latest);
  if (claimed.status === "stopping") void shutdown("expired");
}

async function checkGateway(baseURL) {
  try {
    const response = await fetch(`${baseURL}/health`, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(1200),
    });
    return response.ok && (!managed || response.headers.get("x-swift-sim-gateway-instance") === gatewayInstance);
  } catch { return false; }
}

function tunnelCommand(url) {
  const explicit = process.env.SWIFT_SIM_QUICK_TUNNEL_COMMAND?.trim();
  if (explicit) {
    return {
      executable: "/bin/sh",
      args: ["-lc", `${explicit} ${shellQuote(url)}`],
      identityFragments: [explicit, url],
    };
  }
  if (spawnSync("cloudflared", ["--version"], { stdio: "ignore" }).status === 0) {
    return {
      executable: "cloudflared",
      args: ["tunnel", "--url", url, "--no-autoupdate", "--loglevel", "info"],
      identityFragments: ["cloudflared", "tunnel", "--url", url],
    };
  }
  return {
    executable: "npx",
    args: ["--yes", "wrangler@4", "tunnel", "quick-start", url],
    identityFragments: ["wrangler@4", "quick-start", url],
  };
}

function pipeLogs(child, source) {
  child.stdout.on("data", (chunk) => appendLog(`[${source}] ${chunk.toString("utf8")}`));
  child.stderr.on("data", (chunk) => appendLog(`[${source}] ${chunk.toString("utf8")}`));
}

async function waitForHealth(baseUrl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await checkGateway(baseUrl)) return;
    await sleep(200);
  }
  throw new Error("Device delivery gateway did not become healthy.");
}

async function shutdown(status, error = "", retryAfter, recovery = {}) {
  if (finished) return;
  finished = true;
  stopping.abort();
  clearTimeout(startupTimeout);
  if (expiryTimer) clearTimeout(expiryTimer);
  const exits = await Promise.all([
    terminateChildProcessGroup(tunnel, 5_000),
    terminateChildProcessGroup(gateway, 5_000),
  ]);
  const allExited = exits.every(Boolean);
  writeState({
    status: allExited ? status : "failed-shutdown",
    publicBaseUrl: "",
    ...(Number.isFinite(retryAfter) ? { retryAfter } : {}),
    ...recovery,
    ...(!allExited ? { error: error || "Delivery shutdown could not confirm that every child process exited." } : error ? { error } : {}),
  });
  process.exitCode = status === "failed" || !allExited ? 1 : 0;
}

async function fail(message, retryAfter, recovery) {
  if (finished) return;
  appendLog(`[manager] ${message}\n`);
  await shutdown("failed", message, retryAfter, recovery);
}

async function terminateChildProcessGroup(child, timeoutMs) {
  if (!child?.pid) return true;
  signalProcessGroup(child.pid, "SIGTERM");
  if (await waitForProcessGroupExit(child.pid, timeoutMs)) return true;
  signalProcessGroup(child.pid, "SIGKILL");
  return waitForProcessGroupExit(child.pid, 2_000);
}

function signalProcessGroup(pid, signal) {
  try { process.kill(-Number(pid), signal); } catch {
    try { process.kill(Number(pid), signal); } catch {}
  }
}

async function waitForProcessGroupExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (processGroupIsAlive(pid) && Date.now() < deadline) {
    await sleep(100);
  }
  return !processGroupIsAlive(pid);
}

function processGroupIsAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(-Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function writeState(extra) {
  return publishDeliveryGenerationState(statePath, {
    generation,
    provider,
    ...(gatewayInstance ? { gatewayInstance } : {}),
    createdAt,
    readyAt,
    expiresAt,
    managerPid: process.pid,
    gatewayPid: gateway?.pid || null,
    tunnelPid: tunnel?.pid || null,
    managerIdentity,
    gatewayIdentity,
    tunnelIdentity,
    localBaseUrl,
    ...extra,
  });
}

function processIdentity(pid, commandFragments) {
  const startedAt = requiredProcessStartedAt(pid);
  return { pid, startedAt, commandFragments };
}

function requiredProcessStartedAt(pid) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const startedAt = processStartedAt(pid);
    if (startedAt) return startedAt;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  throw new Error(`Unable to establish process identity for pid ${pid}.`);
}

function processStartedAt(pid) {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" });
  return result.status === 0 ? String(result.stdout || "").trim() : "";
}

function appendLog(value) {
  appendFileSync(logPath, value, { mode: 0o600 });
  try {
    if (statSync(logPath).size <= MAX_LOG_BYTES) return;
    const content = readFileSync(logPath);
    const tail = content.subarray(Math.max(0, content.length - RETAIN_LOG_BYTES));
    writeFileSync(logPath, tail, { mode: 0o600 });
  } catch {}
}

function required(value, label) {
  if (!value) throw new Error(`Missing ${label}.`);
  return value;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
