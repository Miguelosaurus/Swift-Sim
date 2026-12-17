import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { normalizeDeviceBuildTTLMinutes } from "./deviceBuildDefaults.js";
import { preserveCompilerCacheRetirement, retireDeviceBuildCompilerCache } from "./deviceBuildCompilerCachePolicy.js";
import {
  DeviceBuildStore as DeviceBuildStoreCore,
  BUILD_STATE_LOCK_TIMEOUT_CODE,
  MAX_DEVICE_BUILD_LOG_BYTES,
  MAX_DEVICE_BUILD_LOG_LINES,
  boundBuildLogs,
  deviceAppIdentity,
} from "./deviceBuildStoreCore.js";

export { MAX_DEVICE_BUILD_LOG_BYTES, MAX_DEVICE_BUILD_LOG_LINES, deviceAppIdentity };

const LOCK_WAIT_MS = 5_000;
const OWNERLESS_LOCK_GRACE_MS = 250;
const LEGACY_LOCK_MAX_AGE_MS = 30_000;
const RENEWAL_LEASE_MS = 2 * 60 * 1000;
const CLEANUP_RETRY_INTERVAL_MS = 30_000;
const ACTIVE_BUILD_CLEANUP_DELAY_MS = 70 * 60 * 1000;
const MAX_CLEANUP_BACKOFF_MS = 60 * 60 * 1000;
const ACTIVE_BUILD_STATES = new Set([
  "queued",
  "validating",
  "preparing",
  "archiving",
  "building",
  "exporting",
  "delivering",
  "failed",
]);
const REBUILD_ACTIVE_STATES = new Set([
  "queued",
  "validating",
  "preparing",
  "archiving",
  "building",
  "exporting",
  "delivering",
]);

export class DeviceBuildStore extends DeviceBuildStoreCore {
  #readSnapshot;

  readSnapshotVersion() {
    try {
      const s = lstatSync(this.path, { bigint: true });
      if (!s.isFile() || s.nlink !== 1n || (s.mode & 0o077n) || (process.getuid && s.uid !== BigInt(process.getuid()))) return null;
      return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode, s.uid].join(":");
    } catch { return null; }
  }
  constructor(options = {}) {
    const { maintenance = true, ...storeOptions } = options;
    super(storeOptions);
    this.maintenanceEnabled = maintenance;
    // Construction is artifact-cleanup-inert. Destructive artifact cleanup is
    // owned by the explicit guarded boundary and per-operation command paths;
    // never start a maintenance timer from ordinary store construction.
    if (maintenance) this.runMaintenance();
  }

  create(input) {
    const project = input.project || "";
    const workspace = input.workspace || "";
    const build = super.create({ ...input, project: "", workspace: "" });
    build.project = project;
    build.workspace = workspace;
    const artifactRoot = join(dirname(this.path), "device-builds", build.id);
    build.artifacts = { ...(build.artifacts || {}), root: artifactRoot };
    build.control = { ...(build.control || {}), cancelPath: join(artifactRoot, ".cancelled") };
    return this.save(build);
  }

  save(build) {
    return this.withTransaction((state) => {
      const existing = state.builds.get(build.id);
      if (!existing) {
        const error = new Error("Device build was cancelled or deleted.");
        error.code = "SWIFT_SIM_BUILD_CANCELLED";
        throw error;
      }
      const incoming = normalizeIncomingBuild(structuredClone(build));
      preserveCompilerCacheRetirement(incoming, existing);
      incoming.ipaTransfer = existing.ipaTransfer; // Gateway/delivery transactions own this field.
      if (existing.installAlertRequested === true) incoming.installAlertRequested = true;
      incoming.installation = newerInstallation(existing.installation, incoming.installation);
      incoming.logs = mergeLogs(existing.logs, incoming.logs);
      incoming.capabilities = mergeCapabilities(existing.capabilities, incoming.capabilities);
      const pending = existing.pendingRenewal;
      if (pending) {
        const sameLease = incoming.pendingRenewal?.id === pending.id;
        if (sameLease && renewalCandidateIsReady(incoming, pending.target)) {
          const previousCapability = currentCapability(existing);
          if (capabilityIsLive(previousCapability)) {
            incoming.capabilities = mergeCapabilities(incoming.capabilities, [previousCapability]);
          }
          incoming.token = pending.token;
          incoming.tokenExpiredAt = "";
          incoming.installTTLMinutes = pending.target.ttlMinutes;
          incoming.ttlMinutes = pending.target.ttlMinutes;
          incoming.remoteBaseUrl = incoming.remoteBaseUrl || pending.target.remoteBaseUrl;
          delete incoming.pendingRenewal;
        } else {
          // A failed waiter must not cancel a lease that another concurrent
          // waiter may still complete. Preserve the live link and shared lease;
          // the lease is cleared only by a successful commit or its deadline.
          preserveSecurityFields(incoming, existing);
          incoming.pendingRenewal = structuredClone(pending);
        }
      } else if (incoming.pendingRenewal) {
        // This candidate completed after another waiter already committed or
        // the lease expired. It may not overwrite the current live security
        // fields or revive the old lease.
        preserveSecurityFields(incoming, existing);
        delete incoming.pendingRenewal;
      } else if (Number(existing.revision || 0) > Number(incoming.revision || 0)) {
        preserveSecurityFields(incoming, existing);
      } else {
        incoming.tokenExpiredAt = incoming.tokenExpiredAt || existing.tokenExpiredAt || "";
      }

      incoming.revision =
        Math.max(Number(existing.revision || 0), Number(incoming.revision || 0)) + 1;
      incoming.updatedAt = new Date().toISOString();
      state.builds.set(incoming.id, incoming);
      Object.assign(build, structuredClone(incoming));
      return build;
    });
  }

  get(id) {
    return this.readOnly((state) => state.builds.get(id));
  }

  retireCompilerCache(input) { return retireDeviceBuildCompilerCache(this, input); }
  list() {
    const op = (state) => sortedBuilds(state.builds);
    op.cacheKey = "builds:list";
    return this.readOnly(op);
  }

  listApps({ includeArchived = false } = {}) {
    const op = (state) => listAppsFromState(state, includeArchived);
    op.cacheKey = includeArchived ? "apps:all" : "apps:active";
    return this.readOnly(op);
  }

  getApp(id) {
    return this.readOnly(
      (state) => listAppsFromState(state, true).find((app) => app.id === id) || null,
    );
  }

  latestReusableBuildForApp(id) {
    const app = this.getApp(id);
    if (!app) return null;
    return (
      app.builds.find(
        (build) =>
          build.state === "ready" &&
          Boolean(build.project || build.workspace) &&
          Boolean(build.scheme) &&
          Boolean(build.app?.bundleIdentifier) &&
          Boolean(build.app?.teamID),
      ) || null
    );
  }

  nextBuildNumber(app, projectBuildNumber = "") {
    const identity = deviceAppIdentity(app);
    if (!identity) return String(projectBuildNumber || "");
    const projectNumber = parseBuildNumber(projectBuildNumber);
    const previousNumbers = this.list()
      .filter(
        (build) => build.app?.identity === identity || deviceAppIdentity(build.app) === identity,
      )
      .map((build) => parseBuildNumber(build.app?.build))
      .filter((value) => value !== null);
    const previousMaximum = previousNumbers.length > 0 ? Math.max(...previousNumbers) : null;

    if (projectNumber === null && previousMaximum === null) return String(projectBuildNumber || "");
    if (previousMaximum === null) return String(projectNumber);
    if (projectNumber === null) return String(previousMaximum + 1);
    return String(Math.max(projectNumber, previousMaximum + 1));
  }

  findRebuild({ appID, idempotencyKey, activeOnly = false }) {
    return (
      this.list().find((build) => {
        if (build.rebuild?.appID !== appID) return false;
        if (idempotencyKey && build.rebuild?.idempotencyKey !== idempotencyKey) return false;
        return !activeOnly || REBUILD_ACTIVE_STATES.has(build.state);
      }) || null
    );
  }

  createRebuild(source, { appID, idempotencyKey, delivery = "quick-tunnel" }) {
    const build = this.create({
      project: source.project,
      workspace: source.workspace,
      scheme: source.scheme,
      configuration: source.configuration,
      exportMethod: source.exportMethod,
      preserveData: true,
      delivery,
      ttlMinutes: source.installTTLMinutes || source.ttlMinutes,
    });
    build.buildSettings = Array.isArray(source.buildSettings) ? [...source.buildSettings] : [];
    build.allowProvisioningUpdates = Boolean(source.allowProvisioningUpdates);
    build.app = { ...source.app };
    build.signing = {
      ...build.signing,
      method: source.exportMethod || source.signing?.method || "development",
      updateSafe: "identity-check-pending",
      warnings: [],
    };
    build.rebuild = {
      appID,
      sourceBuildID: source.id,
      idempotencyKey,
      expectedBundleIdentifier: source.app.bundleIdentifier,
      expectedTeamID: source.app.teamID,
    };
    build.logs.push("Build requested from Swift Sim on iPhone.");
    return this.save(build);
  }

  renewInstallLink(id, { ttlMinutes } = {}) {
    return this.withTransaction((state) => {
      const build = state.builds.get(id);
      if (!build) return null;

      if (!build.pendingRenewal) {
        const requestedTTLMinutes = normalizeDeviceBuildTTLMinutes(
          ttlMinutes ?? build.installTTLMinutes,
        );
        const custom = build.delivery?.mode === "custom";
        build.pendingRenewal = {
          id: randomUUID(),
          token: randomBytes(24).toString("base64url"),
          createdAt: new Date().toISOString(),
          deadlineAt: new Date(Date.now() + RENEWAL_LEASE_MS).toISOString(),
          previous: {
            expiresAt: build.expiresAt,
            remoteBaseUrl: build.remoteBaseUrl,
            delivery: structuredClone(build.delivery || null),
            installTTLMinutes: build.installTTLMinutes,
          },
          target: {
            ttlMinutes: requestedTTLMinutes,
            remoteBaseUrl: custom ? build.remoteBaseUrl : "",
            deliveryMode: custom ? "custom" : build.delivery?.mode === "managed-tunnel" ? "managed-tunnel" : "quick-tunnel",
          },
        };
        touchBuild(build);
      }

      return renewalCandidate(build, build.pendingRenewal);
    });
  }

  deleteApp(id, { deleteArtifacts = true } = {}) {
    const result = this.withTransaction((state) => {
      const app = listAppsFromState(state, true).find((candidate) => candidate.id === id);
      if (!app) return { deleted: false };
      const now = Date.now();
      const queuedDeliveryReferences = new Set();
      for (const build of app.builds) {
        const active = ACTIVE_BUILD_STATES.has(build.state);
        if (active && build.control?.cancelPath) {
          mkdirSync(dirname(build.control.cancelPath), { recursive: true, mode: 0o700 });
          writeFileSync(
            build.control.cancelPath,
            JSON.stringify({
              buildId: build.id,
              cancelledAt: new Date(now).toISOString(),
            }),
            { mode: 0o600 },
          );
        }
        if (deleteArtifacts && build.artifacts?.root) {
          const delay = active ? ACTIVE_BUILD_CLEANUP_DELAY_MS : 0;
          const job = {
            id: randomUUID(),
            root: build.artifacts.root,
            buildId: build.id,
            createdAt: new Date(now).toISOString(),
            notBefore: new Date(now + delay).toISOString(),
            nextAttemptAt: new Date(now + delay).toISOString(),
            attempts: 0,
            lastError: "",
          };
          state.artifactCleanupJobs.set(job.id, job);
        }
        for (const delivery of [
          build.delivery,
          ...(Array.isArray(build.capabilities)
            ? build.capabilities.map((capability) => capability.delivery)
            : []),
        ]) {
          if (!delivery?.generation || !delivery?.referenceID) continue;
          const key = `${delivery.generation}\0${delivery.referenceID}`;
          if (queuedDeliveryReferences.has(key)) continue;
          queuedDeliveryReferences.add(key);
          const job = {
            id: randomUUID(),
            generation: delivery.generation,
            referenceID: delivery.referenceID,
            buildId: build.id,
            createdAt: new Date(now).toISOString(),
            nextAttemptAt: new Date(now).toISOString(),
            attempts: 0,
            lastError: "",
          };
          state.deliveryReferenceCleanupJobs.set(job.id, job);
        }
        state.builds.delete(build.id);
      }
      state.apps.delete(id);
      return { deleted: true };
    });
    if (result.deleted) this.drainArtifactCleanupJobs();
    return result.deleted;
  }

  scheduleArtifactCleanup({ buildID, root, notBefore }) {
    if (typeof buildID !== "string" || buildID.length === 0) {
      throw new TypeError("Artifact cleanup build ID is required.");
    }
    const canonicalRoot = resolve(join(dirname(this.path), "device-builds", buildID));
    if (typeof root !== "string" || resolve(root) !== canonicalRoot) {
      throw new Error("Artifact cleanup root does not match the canonical device-build root.");
    }
    const dueAt = Date.parse(notBefore || "");
    if (!Number.isFinite(dueAt)) {
      throw new TypeError("Artifact cleanup notBefore must be a valid timestamp.");
    }
    const due = new Date(dueAt).toISOString();
    return this.withTransaction((state) => {
      const existing = [...state.artifactCleanupJobs.values()].find(
        (job) => job.buildId === buildID && resolve(job.root) === canonicalRoot,
      );
      if (existing) return existing;
      const job = {
        id: randomUUID(),
        root: canonicalRoot,
        buildId: buildID,
        createdAt: new Date().toISOString(),
        notBefore: due,
        nextAttemptAt: due,
        attempts: 0,
        lastError: "",
      };
      state.artifactCleanupJobs.set(job.id, job);
      return job;
    });
  }

  listDeliveryReferenceCleanupJobs() {
    return this.readOnly((state) =>
      [...(state.deliveryReferenceCleanupJobs || new Map()).values()].sort((a, b) =>
        String(a.createdAt).localeCompare(String(b.createdAt)),
      ),
    );
  }

  completeDeliveryReferenceCleanupJob(id) {
    return this.withTransaction((state) => state.deliveryReferenceCleanupJobs.delete(id));
  }

  failDeliveryReferenceCleanupJob(id, error) {
    return this.withTransaction((state) => {
      const job = state.deliveryReferenceCleanupJobs.get(id);
      if (!job) return false;
      job.attempts = Number(job.attempts || 0) + 1;
      job.lastError = error instanceof Error ? error.message : String(error);
      job.updatedAt = new Date().toISOString();
      const backoff = Math.min(
        MAX_CLEANUP_BACKOFF_MS,
        CLEANUP_RETRY_INTERVAL_MS * 2 ** Math.min(job.attempts - 1, 7),
      );
      job.nextAttemptAt = new Date(Date.now() + backoff).toISOString();
      return true;
    });
  }

  drainArtifactCleanupJobs() {
    const jobs = this.withLock(() => [...this.readState().artifactCleanupJobs.values()]);
    const now = Date.now();
    for (const job of jobs) {
      const dueAt = Date.parse(job.nextAttemptAt || job.notBefore || job.createdAt || "");
      if (Number.isFinite(dueAt) && dueAt > now) continue;
      try {
        rmSync(job.root, { recursive: true, force: true });
        this.withTransaction((state) => {
          state.artifactCleanupJobs.delete(job.id);
          return true;
        });
      } catch (error) {
        this.withTransaction((state) => {
          const current = state.artifactCleanupJobs.get(job.id);
          if (!current) return false;
          current.attempts = Number(current.attempts || 0) + 1;
          current.lastError = error instanceof Error ? error.message : String(error);
          current.updatedAt = new Date().toISOString();
          const backoff = Math.min(
            MAX_CLEANUP_BACKOFF_MS,
            CLEANUP_RETRY_INTERVAL_MS * 2 ** Math.min(current.attempts - 1, 7),
          );
          current.nextAttemptAt = new Date(Date.now() + backoff).toISOString();
          return false;
        });
      }
    }
  }

  runMaintenance() {
    return this.withLock(() => {
      const state = this.readState();
      const recoveredRenewals = recoverStaleRenewals(state.builds);
      if (!state.needsCompaction && !recoveredRenewals) return false;
      this.writeState(state);
      this.applyState(state);
      return true;
    });
  }

  readOnly(operation) {
    return this.withLock(() => {
      const version = this.readSnapshotVersion();
      const state = version && this.#readSnapshot?.version === version
        ? this.#readSnapshot.state : this.readState();
      this.#readSnapshot = undefined;
      const recoveredRenewals = recoverStaleRenewals(state.builds);
      if (state.needsCompaction || recoveredRenewals) {
        this.writeState(state);
        this.applyState(state);
      }
      if (version && !state.needsCompaction && !recoveredRenewals && this.readSnapshotVersion() === version) {
        this.#readSnapshot = { version, state };
      }
      const value = operation(state);
      return operation.detachedResult ? value : structuredClone(value);
    });
  }

  withTransaction(operation) {
    return this.withLock(() => {
      this.#readSnapshot = undefined;
      const state = this.readState();
      recoverStaleRenewals(state.builds);
      const result = operation(state);
      this.writeState(state);
      this.applyState(state);
      return structuredClone(result);
    });
  }

  withLock(operation) {
    const deadline = Date.now() + LOCK_WAIT_MS;
    const ownerPath = join(this.lockPath, "owner.json");
    const owner = {
      pid: process.pid,
      startedAt: requiredProcessStartedAt(process.pid),
      nonce: randomUUID(),
      createdAt: new Date().toISOString(),
    };

    while (true) {
      let created = false;
      try {
        mkdirSync(this.lockPath, { mode: 0o700 });
        created = true;
        writeFileSync(ownerPath, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
        break;
      } catch (error) {
        if (created) {
          rmSync(this.lockPath, { recursive: true, force: true });
          throw error;
        }
        if (error?.code !== "EEXIST") throw error;
        let existingOwner;
        try {
          existingOwner = JSON.parse(readFileSync(ownerPath, "utf8"));
        } catch {}
        if (existingOwner && !lockOwnerIsAlive(existingOwner)) {
          rmSync(this.lockPath, { recursive: true, force: true });
          continue;
        }
        if (!existingOwner && ownerlessLockIsStale(this.lockPath)) {
          rmSync(this.lockPath, { recursive: true, force: true });
          continue;
        }
        if (Date.now() >= deadline) {
          const timeout = new Error("Timed out waiting for the Swift Sim build-state lock.");
          timeout.code = BUILD_STATE_LOCK_TIMEOUT_CODE;
          throw timeout;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }

    try {
      return operation();
    } finally {
      try {
        const currentOwner = JSON.parse(readFileSync(ownerPath, "utf8"));
        if (currentOwner.pid === owner.pid && currentOwner.nonce === owner.nonce) {
          rmSync(this.lockPath, { recursive: true, force: true });
        }
      } catch {}
    }
  }
}

function renewalCandidate(build, pending) {
  const candidate = structuredClone(build);
  candidate.installTTLMinutes = pending.target.ttlMinutes;
  candidate.ttlMinutes = pending.target.ttlMinutes;
  candidate.expiresAt = "";
  candidate.remoteBaseUrl = pending.target.remoteBaseUrl;
  candidate.delivery = {
    mode: pending.target.deliveryMode,
    provider:
      build.delivery?.provider || (pending.target.deliveryMode === "custom" ? "user-configured" : "cloudflare-quick-tunnel"),
    expiresAt: "",
  };
  candidate.pendingRenewal = structuredClone(pending);
  return candidate;
}

function renewalCandidateIsReady(build, target) {
  const capabilityExpiry = Date.parse(build.expiresAt || "");
  if (!Number.isFinite(capabilityExpiry) || capabilityExpiry <= Date.now()) return false;
  if (normalizeDeviceBuildTTLMinutes(build.installTTLMinutes) !== target.ttlMinutes) return false;
  if (target.deliveryMode === "custom") {
    return (
      build.delivery?.mode === "custom" &&
      build.remoteBaseUrl === target.remoteBaseUrl &&
      build.delivery?.expiresAt === build.expiresAt
    );
  }
  const deliveryExpiry = Date.parse(build.delivery?.expiresAt || "");
  return (
    build.delivery?.mode === target.deliveryMode &&
    Boolean(build.remoteBaseUrl) &&
    Number.isFinite(deliveryExpiry) &&
    deliveryExpiry >= capabilityExpiry
  );
}

function preserveSecurityFields(target, source) {
  target.token = source.token;
  target.tokenExpiredAt = source.tokenExpiredAt || "";
  target.expiresAt = source.expiresAt;
  target.remoteBaseUrl = source.remoteBaseUrl;
  target.delivery = structuredClone(source.delivery || null);
  target.installTTLMinutes = source.installTTLMinutes;
  target.ttlMinutes = source.installTTLMinutes;
  target.capabilities = normalizeCapabilities(source.capabilities);
}

function recoverStaleRenewals(builds) {
  const now = Date.now();
  let changed = false;
  for (const build of builds.values()) {
    const normalizedCapabilities = normalizeCapabilities(build.capabilities, now);
    if (JSON.stringify(normalizedCapabilities) !== JSON.stringify(build.capabilities || [])) {
      build.capabilities = normalizedCapabilities;
      changed = true;
    }
    const deadline = Date.parse(build.pendingRenewal?.deadlineAt || "");
    if (!build.pendingRenewal || (Number.isFinite(deadline) && deadline > now)) continue;
    delete build.pendingRenewal;
    touchBuild(build);
    changed = true;
  }
  return changed;
}

function normalizeIncomingBuild(build) {
  build.app = build.app || {};
  build.app.identity = build.app.identity || deviceAppIdentity(build.app);
  build.installation = normalizeInstallation(build.installation);
  build.logs = boundBuildLogs(build.logs);
  build.revision = Number(build.revision || 0);
  build.tokenExpiredAt = build.tokenExpiredAt || "";
  build.installTTLMinutes = normalizeDeviceBuildTTLMinutes(
    build.installTTLMinutes ?? build.ttlMinutes,
  );
  build.ttlMinutes = build.installTTLMinutes;
  build.capabilities = normalizeCapabilities(build.capabilities);
  return build;
}

function currentCapability(build) {
  return {
    token: build.token || "",
    expiresAt: build.expiresAt || "",
    remoteBaseUrl: build.remoteBaseUrl || "",
    delivery: structuredClone(build.delivery || null),
    installTTLMinutes: build.installTTLMinutes,
    createdAt: build.updatedAt || build.createdAt || new Date().toISOString(),
  };
}

function capabilityIsLive(capability, now = Date.now()) {
  const expiresAt = Date.parse(capability?.expiresAt || "");
  return Boolean(capability?.token) && Number.isFinite(expiresAt) && expiresAt > now;
}

function normalizeCapabilities(capabilities, now = Date.now()) {
  const byToken = new Map();
  for (const capability of Array.isArray(capabilities) ? capabilities : []) {
    const normalized = {
      token: String(capability?.token || ""),
      expiresAt: String(capability?.expiresAt || ""),
      remoteBaseUrl: String(capability?.remoteBaseUrl || ""),
      delivery: capability?.delivery ? structuredClone(capability.delivery) : null,
      installTTLMinutes: normalizeDeviceBuildTTLMinutes(capability?.installTTLMinutes),
      createdAt: String(capability?.createdAt || ""),
    };
    if (!capabilityIsLive(normalized, now)) continue;
    byToken.set(normalized.token, normalized);
  }
  return [...byToken.values()].sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
}

function mergeCapabilities(first, second) {
  return normalizeCapabilities([...(first || []), ...(second || [])]);
}

function normalizeInstallation(installation = {}) {
  return {
    state: installation.state || "unknown",
    requestedAt: installation.requestedAt || "",
    verifiedAt: installation.verifiedAt || "",
    ...(["apple-device", "live-client"].includes(installation.source) ? { source: installation.source } : {}),
    ...(validInstallationDate(installation.launchConfirmedAt) ? { launchConfirmedAt: installation.launchConfirmedAt } : {}),
    ...(validInstallationDate(installation.lastSeenAt) ? { lastSeenAt: installation.lastSeenAt } : {}),
    ...(/^[a-f0-9]{64}$/.test(installation.launchFingerprint || "") ? { launchFingerprint: installation.launchFingerprint } : {}),
    ...(/^[a-f0-9]{64}$/.test(installation.launchProcessFingerprint || "") ? { launchProcessFingerprint: installation.launchProcessFingerprint } : {}),
    updatedAt: installation.updatedAt || installation.lastSeenAt || installation.verifiedAt || installation.requestedAt || "",
    verificationDeadlineAt: installation.verificationDeadlineAt || "",
    devices: Array.isArray(installation.devices) ? installation.devices : [],
  };
}

function newerInstallation(first = {}, second = {}) {
  const a = normalizeInstallation(first);
  const b = normalizeInstallation(second);
  const aParsed = Date.parse(a.updatedAt || "");
  const bParsed = Date.parse(b.updatedAt || "");
  const aTime = Number.isFinite(aParsed) ? aParsed : -Infinity;
  const bTime = Number.isFinite(bParsed) ? bParsed : -Infinity;
  const rank = { unknown: 0, requested: 1, "different-version": 2, "launch-confirmed": 3, verified: 4 };
  const chooseA = (Number.isFinite(aTime) ? aTime : -Infinity) > (Number.isFinite(bTime) ? bTime : -Infinity)
    || (aTime === bTime && (rank[a.state] || 0) > (rank[b.state] || 0));
  const latest = chooseA ? a : b;
  const launch = Date.parse(a.lastSeenAt || "") > Date.parse(b.lastSeenAt || "") ? a : b.lastSeenAt ? b : a;
  if (!launch.launchConfirmedAt) return latest;
  // Ordinary build saves cannot erase helper-owned launch history, including
  // a newer unknown observation from an unreachable/different phone.
  return {
    ...latest,
    ...(latest.state === "verified" ? {} : { state: "launch-confirmed", source: "live-client" }),
    launchConfirmedAt: launch.launchConfirmedAt, lastSeenAt: launch.lastSeenAt,
    launchFingerprint: launch.launchFingerprint, launchProcessFingerprint: launch.launchProcessFingerprint,
  };
}

function validInstallationDate(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : "";
}

function finiteDate(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function mergeLogs(first = [], second = []) {
  const prefix = Array.isArray(first) ? first : [];
  const suffix = Array.isArray(second) ? second : [];
  let overlap = Math.min(prefix.length, suffix.length);
  while (overlap > 0) {
    const left = prefix.slice(prefix.length - overlap);
    const right = suffix.slice(0, overlap);
    if (left.every((line, index) => line === right[index])) break;
    overlap -= 1;
  }
  return boundBuildLogs([...prefix, ...suffix.slice(overlap)]);
}

function sortedBuilds(builds) {
  return [...builds.values()].sort((a, b) =>
    String(b.createdAt).localeCompare(String(a.createdAt)),
  );
}

function listAppsFromState(state, includeArchived) {
  const grouped = new Map();
  const builds = sortedBuilds(state.builds);
  for (const build of builds) {
    const identity = build.app?.identity || deviceAppIdentity(build.app);
    // A failed build that never resolved a signed bundle is diagnostic
    // history, not an app. Treating its UUID as an app creates duplicate rows.
    if (!identity) continue;
    if (!grouped.has(identity)) {
      const saved = state.apps.get(identity) || {};
      const isInternal = isInternalCatalogBuild(build);
      grouped.set(identity, {
        id: identity,
        name: build.app?.name || build.scheme || "iOS App",
        bundleIdentifier: build.app?.bundleIdentifier || "",
        teamID: build.app?.teamID || "",
        archivedAt: saved.archivedAt || (isInternal ? build.createdAt : ""),
        builds: [],
      });
    }
    grouped.get(identity).builds.push(build);
  }
  return [...grouped.values()]
    .filter((app) => includeArchived || !app.archivedAt)
    .sort((a, b) =>
      String(b.builds[0]?.createdAt || "").localeCompare(String(a.builds[0]?.createdAt || "")),
    );
}

export function isInternalCatalogBuild(build = {}) {
  const project = String(build.project || build.workspace || "").replaceAll("\\", "/");
  const bundleIdentifier = String(build.app?.bundleIdentifier || "").toLowerCase();
  return (
    project.includes("/Swift-Sim/.build/qa-") ||
    (project.includes("/Swift-Sim/Companion/") && bundleIdentifier !== "com.seaandsea.swiftsimcompanion") ||
    project.includes("/SwiftSimPhysicalProbe/") ||
    (project.includes("/tmp/") && bundleIdentifier.endsWith(".test")) ||
    project.includes("/swift-sim-benchmark-") ||
    project.includes("/swift-sim-debug-device-") ||
    project.includes("benchmarks/fixtures/") ||
    bundleIdentifier === "dev.local.mirrorqa" ||
    bundleIdentifier === "dev.local.swiftsimcompanion" ||
    bundleIdentifier === "com.seaandsea.swiftsimupdateprobe" ||
    bundleIdentifier === "com.miguel.swift-sim-physical-probe" ||
    bundleIdentifier === "com.swiftsim.benchmark.catalog"
  );
}

function parseBuildNumber(value) {
  const text = String(value || "").trim();
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : null;
}

function touchBuild(build) {
  build.revision = Number(build.revision || 0) + 1;
  build.updatedAt = new Date().toISOString();
}

function lockOwnerIsAlive(owner) {
  if (!processIsAlive(owner?.pid)) return false;
  if (!owner?.startedAt) {
    const createdAt = Date.parse(owner?.createdAt || "");
    return Number.isFinite(createdAt) && Date.now() - createdAt < LEGACY_LOCK_MAX_AGE_MS;
  }
  return processStartedAt(owner.pid) === owner.startedAt;
}

function requiredProcessStartedAt(pid) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const startedAt = processStartedAt(pid);
    if (startedAt) return startedAt;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  throw new Error(
    "Unable to establish a process start identity for the Swift Sim build-state lock.",
  );
}

let cachedSelfStartedAt = "";
export function processStartedAt(pid) {
  if (Number(pid) === process.pid && cachedSelfStartedAt) return cachedSelfStartedAt;
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" });
  const out = result.status === 0 ? String(result.stdout || "").trim() : "";
  return Number(pid) === process.pid && out ? (cachedSelfStartedAt = out) : out;
}

function processIsAlive(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return false;
  try { process.kill(numericPid, 0); return true; } catch { return false; }
}

function ownerlessLockIsStale(lockPath) {
  try { return Date.now() - statSync(lockPath).mtimeMs >= OWNERLESS_LOCK_GRACE_MS; } catch { return false; }
}
