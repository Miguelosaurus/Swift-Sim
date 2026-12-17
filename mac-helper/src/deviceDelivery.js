import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { createServer } from "node:net";
import { managedDeliveryEnrollmentPath, managedDeliveryEnabled, managedDeliveryError } from "./managedDeliveryClient.js";
import { MANAGED_DELIVERY_PORT, MANAGED_DELIVERY_PROVIDER } from "./managedDeliveryProtocol.js";
import {
  DEFAULT_DEVICE_BUILD_TTL_MINUTES,
  normalizeDeviceBuildTTLMinutes,
} from "./deviceBuildDefaults.js";
import {
  DeviceDeliveryAdapter as DeviceDeliveryAdapterCore,
  DeviceDeliveryError as DeviceDeliveryErrorCore,
} from "./deviceDeliveryCore.js";
import {
  addDeliveryGenerationReference,
  generationReferences,
  mutateDeliveryGenerationState,
  readDeliveryGenerationState,
  removeDeliveryGenerationReference,
} from "./deviceDeliveryState.js";

export {
  deviceDeliveryRequestAllowed,
  parseQuickTunnelUrl,
} from "./deviceDeliveryCore.js";

const LIFECYCLE_LOCK_WAIT_MS = 60_000;
const OWNERLESS_LOCK_GRACE_MS = 250;
const LEGACY_LOCK_MAX_AGE_MS = 2 * 60_000;
const DEFAULT_READINESS_TIMEOUT_MS = 45_000;
const GENERATION_PREFIX = ".generation-";

export class DeviceDeliveryError extends DeviceDeliveryErrorCore {}

export class DeviceDeliveryAdapter extends DeviceDeliveryAdapterCore {
  constructor(options = {}) {
    super(options);
    this.lifecycleLockPath = `${this.statePath}.lifecycle.lock`;
    this.managedEnrollmentPath = options.managedEnrollmentPath || managedDeliveryEnrollmentPath();
    this.managedPausePath = `${this.statePath}.managed-paused`;
    this.readinessTimeoutMs = positiveTimeout(
      options.readinessTimeoutMs,
      DEFAULT_READINESS_TIMEOUT_MS,
    );
  }

  managedDeliveryEnabled() { return managedDeliveryEnabled(this.managedEnrollmentPath); }

  managedRecoveryAllowed() { return !existsSync(this.managedPausePath); }

  async canServeManagedLink(baseURL) {
    const state = this.statuses().find((state) => state.provider === MANAGED_DELIVERY_PROVIDER
      && state.publicBaseUrl === baseURL && deliveryIsReusable(state, 0));
    return state ? managedRouteResponds(state) : false;
  }

  async ensure({ ttlMinutes = DEFAULT_DEVICE_BUILD_TTL_MINUTES, cancelPath = "", referenceID = "", managed = false, keepUntil = "", background = false } = {}) {
    ttlMinutes = normalizeDeviceBuildTTLMinutes(ttlMinutes);
    throwIfDeliveryCancelled(cancelPath);
    const release = await acquireLifecycleLock(this.lifecycleLockPath).catch(error => {
      throw managed ? managedDeliveryError() : error;
    });
    try {
      throwIfDeliveryCancelled(cancelPath);
      if (managed && !this.managedRecoveryAllowed()) {
        if (background) throw managedDeliveryError();
        rmSync(this.managedPausePath, { force: true });
      }
      this.reapExpiredGenerations();
      const records = deliveryStateRecords(this.statePath);
      const managedKeepUntil = () => keepUntil || new Date(Date.now() + ttlMinutes * 60_000 + 5_000).toISOString();
      const reusableRecord = records
        .filter(({ state }) => (state.provider === MANAGED_DELIVERY_PROVIDER) === managed
          && deliveryIsReusable(state, managed ? 0 : ttlMinutes))
        .sort((a, b) => Date.parse(a.state.expiresAt || "") - Date.parse(b.state.expiresAt || ""))[0];
      if (reusableRecord) {
        if (managed && !await managedRouteResponds(reusableRecord.state)) throw managedDeliveryError({ retryAfter: 5 });
        const referenced = addDeliveryGenerationReference(
          reusableRecord.path,
          reusableRecord.state.generation,
          referenceID,
          managed ? { expiresAt: managedKeepUntil() } : undefined,
        );
        return { ...referenced, reused: true };
      }
      if (managed && records.some(({ state }) => state.provider === MANAGED_DELIVERY_PROVIDER
        && recordedDeliveryProcessesAlive(state))) throw managedDeliveryError({ retryAfter: 5 });

      const generation = randomUUID();
      const generationStatePath = deliveryGenerationStatePath(this.statePath, generation);
      const generationLogPath = deliveryGenerationLogPath(this.logPath, generation);
      const hasLiveGeneration = records.some(({ state }) => recordedDeliveryProcessesAlive(state));
      const gatewayPort = managed ? MANAGED_DELIVERY_PORT : this.gatewayPort && !hasLiveGeneration
        ? this.gatewayPort
        : await availableLoopbackPort();
      const child = spawn(process.execPath, [
        this.managerPath,
        "--generation", generation,
        "--state-path", generationStatePath,
        "--log-path", generationLogPath,
        "--helper-path", this.helperPath,
        "--gateway-port", String(gatewayPort),
        "--ttl-minutes", String(ttlMinutes),
        ...(managed ? ["--managed-enrollment", this.managedEnrollmentPath] : []),
      ], {
        detached: true,
        stdio: "ignore",
        env: process.env,
      });
      child.unref();
      let launchError = null;
      let childExited = false;
      let ready = false;
      child.once("error", (error) => { launchError = error; });
      child.once("exit", () => { childExited = true; });

      try {
        const deadline = Date.now() + (managed ? Math.max(65_000, this.readinessTimeoutMs) : this.readinessTimeoutMs);
        while (Date.now() < deadline) {
          await sleep(Math.min(250, this.readinessTimeoutMs));
          if (launchError) {
            throw new DeviceDeliveryError(`Temporary delivery manager could not start: ${launchError.message}`);
          }
          const state = readDeliveryGenerationState(generationStatePath);
          if (cancelPath && existsSync(cancelPath)) {
            throw deliveryCancelledError();
          }
          if (!state || state.generation !== generation) {
            if (childExited) {
              throw new DeviceDeliveryError(
                `Temporary delivery manager exited before publishing state. Log: ${generationLogPath}`,
              );
            }
            continue;
          }
          if (state.status === "failed" || state.status === "failed-shutdown") {
            if (managed) throw managedDeliveryError({
              retryAfter: state.retryAfter,
              permanent: state.permanent === true,
              enrollmentRequired: state.enrollmentRequired === true,
            });
            throw new DeviceDeliveryError(state.error || `Temporary delivery tunnel failed. Log: ${generationLogPath}`);
          }
          if (childExited) {
            throw new DeviceDeliveryError(
              `Temporary delivery manager exited before delivery became ready. Log: ${generationLogPath}`,
            );
          }
          if (state.status === "ready" && state.publicBaseUrl && deliveryProcessesAreOwned(state)) {
            const referenced = addDeliveryGenerationReference(
              generationStatePath,
              generation,
              referenceID,
              managed ? { expiresAt: managedKeepUntil() } : undefined,
            );
            ready = true;
            return { ...referenced, reused: false };
          }
        }
        throw new DeviceDeliveryError(`Temporary delivery tunnel did not become ready. Log: ${generationLogPath}`);
      } finally {
        if (!ready) {
          cleanupUnclaimedDeliveryGeneration({
            childPid: child.pid,
            generation,
            generationStatePath,
            statePath: this.statePath,
            logPath: this.logPath,
          });
        }
      }
    } catch (error) {
      if (managed && !error?.code) throw managedDeliveryError();
      throw error;
    } finally {
      release();
    }
  }

  statuses() {
    return deliveryStateRecords(this.statePath).map(({ state }) => state);
  }

  stopGeneration(generation, { referenceID = "" } = {}) {
    const release = acquireLifecycleLockSync(this.lifecycleLockPath);
    try {
      const record = deliveryStateRecords(this.statePath)
        .find(({ state }) => state.generation === generation);
      if (!record) return true;
      let currentState = record.state;
      const references = generationReferences(currentState);
      if (referenceID) {
        currentState = removeDeliveryGenerationReference(record.path, generation, referenceID);
        if (generationReferences(currentState).length > 0) return true;
      } else if (references.length > 0) {
        return false;
      } else {
        currentState = readDeliveryGenerationState(record.path, { allowMissing: false });
        if (generationReferences(currentState).length > 0) return false;
      }
      const outcome = terminateOwnedDelivery(currentState);
      if (outcome.allExited) {
        removeGenerationFiles({
          statePath: this.statePath,
          logPath: this.logPath,
          recordPath: record.path,
          state: currentState,
        });
      } else {
        persistShutdownOutcome(record.path, currentState, outcome);
      }
      return outcome.allExited;
    } finally {
      release();
    }
  }

  status() {
    const states = this.statuses();
    const active = states.filter((state) => recordedDeliveryProcessesAlive(state));
    const selected = active
      .filter((state) => state.status === "ready")
      .sort(newestFirst)[0]
      || active.sort(newestFirst)[0]
      || states.sort(newestFirst)[0]
      || {
        status: "stopped",
        provider: "cloudflare-quick-tunnel",
        publicBaseUrl: "",
      };
    return {
      ...selected,
      activeGenerations: active.length,
    };
  }

  stop() {
    const release = acquireLifecycleLockSync(this.lifecycleLockPath);
    try {
      if (this.managedDeliveryEnabled())
        writeStateFile(this.managedPausePath, { stoppedAt: new Date().toISOString() });
      const records = deliveryStateRecords(this.statePath);
      let signalled = false;
      const survivors = [];
      for (const { path } of records) {
        const currentState = readDeliveryGenerationState(path, { allowMissing: false });
        const outcome = terminateOwnedDelivery(currentState);
        signalled = outcome.signalled || signalled;
        if (outcome.allExited) {
          removeGenerationFiles({
            statePath: this.statePath,
            logPath: this.logPath,
            recordPath: path,
            state: currentState,
          });
        } else {
          survivors.push(currentState.generation || path);
          persistShutdownOutcome(path, currentState, outcome);
        }
      }

      if (survivors.length === 0) {
        writeStateFile(this.statePath, {
          generation: randomUUID(),
          status: "stopped",
          provider: "cloudflare-quick-tunnel",
          publicBaseUrl: "",
          activeGenerations: 0,
          stoppedAt: new Date().toISOString(),
        });
      } else if (!records.some(({ path }) => path === this.statePath)) {
        writeStateFile(this.statePath, {
          generation: randomUUID(),
          status: "failed-shutdown",
          provider: "cloudflare-quick-tunnel",
          publicBaseUrl: "",
          activeGenerations: survivors.length,
          survivingGenerations: survivors,
          error: "One or more delivery processes are still alive or could not be safely verified.",
          updatedAt: new Date().toISOString(),
        });
      }
      return signalled && survivors.length === 0;
    } finally {
      release();
    }
  }

  reapExpiredGenerations() {
    const now = Date.now();
    for (const { path } of deliveryStateRecords(this.statePath)) {
      const currentState = readDeliveryGenerationState(path, { allowMissing: false });
      const expired = Number.isFinite(Date.parse(currentState.expiresAt || ""))
        && Date.parse(currentState.expiresAt) <= now;
      const terminal = ["expired", "failed", "stopped", "failed-shutdown"].includes(currentState.status);
      if (!expired && !terminal) continue;
      const outcome = terminateOwnedDelivery(currentState);
      if (outcome.allExited) {
        removeGenerationFiles({
          statePath: this.statePath,
          logPath: this.logPath,
          recordPath: path,
          state: currentState,
        });
      } else {
        persistShutdownOutcome(path, currentState, outcome);
      }
    }
  }
}

export function deliveryGenerationStatePath(statePath, generation) {
  return `${statePath}${GENERATION_PREFIX}${generation}.json`;
}

export function deliveryGenerationLogPath(logPath, generation) {
  return `${logPath}${GENERATION_PREFIX}${generation}.log`;
}

export function buildCapabilityExpiresAt({
  ttlMinutes = DEFAULT_DEVICE_BUILD_TTL_MINUTES,
  deliveryExpiresAt = "",
  now = Date.now(),
} = {}) {
  const requestedExpiry = now + normalizeDeviceBuildTTLMinutes(ttlMinutes) * 60_000;
  const deliveryExpiry = Date.parse(deliveryExpiresAt || "");
  return new Date(Number.isFinite(deliveryExpiry)
    ? Math.min(requestedExpiry, deliveryExpiry)
    : requestedExpiry).toISOString();
}

function deliveryStateRecords(statePath) {
  const records = [];
  const legacy = readDeliveryGenerationState(statePath);
  if (legacy) records.push({ path: statePath, state: legacy });

  const directory = dirname(statePath);
  const prefix = `${basename(statePath)}${GENERATION_PREFIX}`;
  try {
    for (const name of readdirSync(directory)) {
      if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
      const path = join(directory, name);
      const state = readDeliveryGenerationState(path);
      if (state) records.push({ path, state });
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return records;
}

function newestFirst(a, b) {
  return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
}

function deliveryIsReusable(state, ttlMinutes) {
  if (state.status !== "ready" || !state.publicBaseUrl) return false;
  if (!deliveryProcessesAreOwned(state)) return false;
  const requiredLifetime = ttlMinutes === 0 ? 5_000 : normalizeDeviceBuildTTLMinutes(ttlMinutes) * 60_000 - 30_000;
  return Date.parse(state.expiresAt || "") > Date.now() + requiredLifetime;
}

async function managedRouteResponds(state) {
  if (!state.gatewayInstance) return false;
  try {
    const response = await fetch(`${state.publicBaseUrl}/health`, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(1200),
    });
    await response.body?.cancel();
    return response.ok && response.headers.get("x-swift-sim-gateway-instance") === state.gatewayInstance;
  } catch { return false; }
}

function deliveryProcessesAreOwned(state) {
  return processIdentityMatches(state.managerIdentity)
    && processIdentityMatches(state.gatewayIdentity)
    && processIdentityMatches(state.tunnelIdentity);
}

function recordedDeliveryProcessesAlive(state) {
  return deliveryIdentities(state).some(recordedIdentityIsAlive)
    || legacyDeliveryPIDs(state).some(processIsAlive);
}

function recordedDeliveryProcessesExited(state) {
  return deliveryIdentities(state).every((identity) => !recordedIdentityIsAlive(identity))
    && legacyDeliveryPIDs(state).every((pid) => !processIsAlive(pid));
}

function recordedIdentityIsAlive(identity) {
  if (!identity) return false;
  return processIdentityMatches(identity)
    ? processGroupIsAlive(identity.pid)
    : processIsAlive(identity.pid);
}

function deliveryIdentities(state) {
  return [state.managerIdentity, state.gatewayIdentity, state.tunnelIdentity].filter(Boolean);
}

function legacyDeliveryPIDs(state) {
  if (deliveryIdentities(state).length > 0) return [];
  return [state.managerPid, state.gatewayPid, state.tunnelPid]
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function terminateOwnedDelivery(state) {
  const identities = deliveryIdentities(state);
  const legacyPIDs = legacyDeliveryPIDs(state);
  if (identities.length === 0 && legacyPIDs.length === 0) {
    return { signalled: false, allExited: true, survivors: [] };
  }
  let signalled = false;

  if (processIdentityMatches(state.managerIdentity)) {
    signalled = true;
    const managerPid = Number(state.managerIdentity.pid);
    try { process.kill(-managerPid, "SIGTERM"); } catch {
      try { process.kill(managerPid, "SIGTERM"); } catch {}
    }
    waitForIdentityExit(state.managerIdentity, 5_000);
  }

  for (const identity of [state.gatewayIdentity, state.tunnelIdentity]) {
    if (!processIdentityMatches(identity)) continue;
    signalled = true;
    signalProcessGroup(identity.pid, "SIGTERM");
  }
  for (const identity of [state.gatewayIdentity, state.tunnelIdentity]) {
    waitForProcessGroupExit(identity?.pid, 2_000);
    if (!processGroupIsAlive(identity?.pid)) continue;
    signalProcessGroup(identity.pid, "SIGKILL");
    waitForProcessGroupExit(identity.pid, 1_000);
  }

  if (processIdentityMatches(state.managerIdentity)) {
    try { process.kill(Number(state.managerIdentity.pid), "SIGKILL"); } catch {}
    waitForIdentityExit(state.managerIdentity, 2_000);
  }

  const survivors = [
    ...identities
      .filter(recordedIdentityIsAlive)
      .map((identity) => ({
        pid: Number(identity.pid),
        ownershipVerified: processIdentityMatches(identity),
        processGroupAlive: processGroupIsAlive(identity.pid),
      })),
    ...legacyDeliveryPIDs(state)
      .filter(processIsAlive)
      .map((pid) => ({ pid, ownershipVerified: false, legacy: true })),
  ];
  return {
    signalled,
    allExited: recordedDeliveryProcessesExited(state),
    survivors,
  };
}

function cleanupUnclaimedDeliveryGeneration({
  childPid,
  generation,
  generationStatePath,
  statePath,
  logPath,
}) {
  let state = null;
  try { state = readDeliveryGenerationState(generationStatePath); } catch {}
  if (state?.generation === generation) {
    const outcome = terminateOwnedDelivery(state);
    if (outcome.allExited) {
      if (state.status !== "failed") {
        removeGenerationFiles({
          statePath,
          logPath,
          recordPath: generationStatePath,
          state,
        });
      }
    } else {
      persistShutdownOutcome(generationStatePath, state, outcome);
    }
    return;
  }

  signalProcessGroup(childPid, "SIGTERM");
  waitForProcessGroupExit(childPid, 5_000);
  if (processGroupIsAlive(childPid)) {
    signalProcessGroup(childPid, "SIGKILL");
    waitForProcessGroupExit(childPid, 2_000);
  }

  try { state = readDeliveryGenerationState(generationStatePath); } catch { return; }
  if (state?.generation !== generation) return;
  const outcome = terminateOwnedDelivery(state);
  if (outcome.allExited) {
    if (state.status !== "failed") {
      removeGenerationFiles({
        statePath,
        logPath,
        recordPath: generationStatePath,
        state,
      });
    }
  } else {
    persistShutdownOutcome(generationStatePath, state, outcome);
  }
}

function persistShutdownOutcome(path, state, outcome) {
  if (outcome.allExited) return;
  mutateDeliveryGenerationState(path, state.generation, (current) => ({
    ...current,
    status: "failed-shutdown",
    publicBaseUrl: "",
    error: "Delivery shutdown could not confirm that every recorded process exited.",
    survivingProcesses: outcome.survivors,
    updatedAt: new Date().toISOString(),
  }));
}

function removeGenerationFiles({ logPath, recordPath, state }) {
  rmSync(recordPath, { force: true });
  if (state.generation) {
    rmSync(deliveryGenerationLogPath(logPath, state.generation), { force: true });
  }
}

function processIdentityMatches(identity) {
  if (!identity || !identity.startedAt || !processIsAlive(identity.pid)) return false;
  const command = processCommand(identity.pid);
  if (!command) return false;
  const fragments = Array.isArray(identity.commandFragments) ? identity.commandFragments : [];
  if (!fragments.every((fragment) => command.includes(String(fragment)))) return false;
  return processStartedAt(identity.pid) === identity.startedAt;
}

function processCommand(pid) {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  return result.status === 0 ? String(result.stdout || "").trim() : "";
}

function requiredProcessStartedAt(pid) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const startedAt = processStartedAt(pid);
    if (startedAt) return startedAt;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  throw new DeviceDeliveryError("Unable to establish a process start identity for the delivery lifecycle lock.");
}

let cachedSelfStartedAt = "";
function processStartedAt(pid) {
  if (Number(pid) === process.pid && cachedSelfStartedAt) return cachedSelfStartedAt;
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" });
  const startedAt = result.status === 0 ? String(result.stdout || "").trim() : "";
  if (Number(pid) === process.pid && startedAt) cachedSelfStartedAt = startedAt;
  return startedAt;
}

function processIsAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function waitForIdentityExit(identity, timeoutMs) {
  if (!identity) return;
  const deadline = Date.now() + timeoutMs;
  while (processIdentityMatches(identity) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

function signalProcessGroup(pid, signal) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return;
  try { process.kill(-Number(pid), signal); } catch {
    try { process.kill(Number(pid), signal); } catch {}
  }
}

function waitForProcessGroupExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (processGroupIsAlive(pid) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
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

function throwIfDeliveryCancelled(cancelPath) {
  if (!cancelPath || !existsSync(cancelPath)) return;
  throw deliveryCancelledError();
}

function deliveryCancelledError() {
  const error = new DeviceDeliveryError("Device build was cancelled while delivery was starting.");
  error.code = "SWIFT_SIM_BUILD_CANCELLED";
  return error;
}

async function acquireLifecycleLock(lockPath) {
  const deadline = Date.now() + LIFECYCLE_LOCK_WAIT_MS;
  while (true) {
    const release = tryAcquireLifecycleLock(lockPath);
    if (release) return release;
    if (Date.now() >= deadline) throw new DeviceDeliveryError("Timed out waiting for the device-delivery lifecycle lock.");
    await sleep(50);
  }
}

function acquireLifecycleLockSync(lockPath) {
  const deadline = Date.now() + LIFECYCLE_LOCK_WAIT_MS;
  while (true) {
    const release = tryAcquireLifecycleLock(lockPath);
    if (release) return release;
    if (Date.now() >= deadline) throw new DeviceDeliveryError("Timed out waiting for the device-delivery lifecycle lock.");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

function tryAcquireLifecycleLock(lockPath) {
  const ownerPath = join(lockPath, "owner.json");
  const owner = {
    pid: process.pid,
    startedAt: requiredProcessStartedAt(process.pid),
    nonce: randomUUID(),
    createdAt: new Date().toISOString(),
  };
  let created = false;
  try {
    mkdirSync(lockPath, { mode: 0o700 });
    created = true;
    writeFileSync(ownerPath, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
    return () => {
      try {
        const current = JSON.parse(readFileSync(ownerPath, "utf8"));
        if (current.pid === owner.pid && current.nonce === owner.nonce) {
          rmSync(lockPath, { recursive: true, force: true });
        }
      } catch {}
    };
  } catch (error) {
    if (created) {
      rmSync(lockPath, { recursive: true, force: true });
      throw error;
    }
    if (error?.code !== "EEXIST") throw error;
    let current;
    try { current = JSON.parse(readFileSync(ownerPath, "utf8")); } catch {}
    if ((current && !lockOwnerIsAlive(current)) || (!current && ownerlessLockIsStale(lockPath))) {
      rmSync(lockPath, { recursive: true, force: true });
    }
    return null;
  }
}

function lockOwnerIsAlive(owner) {
  if (!processIsAlive(owner?.pid)) return false;
  if (!owner?.startedAt) {
    const createdAt = Date.parse(owner?.createdAt || "");
    return Number.isFinite(createdAt) && Date.now() - createdAt < LEGACY_LOCK_MAX_AGE_MS;
  }
  return processStartedAt(owner.pid) === owner.startedAt;
}

function ownerlessLockIsStale(lockPath) {
  try {
    return Date.now() - statSync(lockPath).mtimeMs >= OWNERLESS_LOCK_GRACE_MS;
  } catch {
    return false;
  }
}

function writeStateFile(path, state) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, JSON.stringify(state, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporaryPath, path);
  } catch (error) {
    try { rmSync(temporaryPath, { force: true }); } catch {}
    throw error;
  }
}

function positiveTimeout(value, fallback) {
  const timeout = Number(value);
  return Number.isFinite(timeout) && timeout > 0 ? Math.floor(timeout) : fallback;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function availableLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}
