// @ts-check

import { DeviceBuildStore } from "../deviceBuildStore.js";
import { normalizeDeviceBuildTTLMinutes } from "../deviceBuildDefaults.js";
import {
  normalizeDeviceBuildRecord,
  normalizeDeviceBuildStateSnapshot,
} from "./sqliteDeviceBuildStateRepository.js";

/** @typedef {import("../contracts/deviceBuildRepository.js").DeviceBuildStateSnapshot} DeviceBuildStateSnapshot */
/** @typedef {import("./swiftSimSqliteDatabase.js").SwiftSimSqliteDatabase} SwiftSimSqliteDatabase */

/**
 * SQLite transaction seam for the existing DeviceBuildStore business logic.
 * The domain record format and cleanup policy remain unchanged; only the
 * authoritative durable backing store changes after the global Phase-4 epoch.
 */
export class SqliteDeviceBuildMutationRepository {
  /** @type {SwiftSimSqliteDatabase} */
  #database;
  #readBuilds;
  #getBuild;
  #readApps;
  #readArtifactJobs;
  #readDeliveryJobs;
  #deleteBuildByID;
  #deleteAppByID;
  #deleteArtifactJobByID;
  #deleteDeliveryJobByID;
  #upsertBuild;
  #upsertApp;
  #upsertArtifactJob;
  #upsertDeliveryJob;
  #dataVersionStmt;
  #totalChangesStmt;
  /** @type {{ dataVersion: number, totalChanges: number, nextExpiryAt: number, state: ReturnType<typeof snapshotToMutableState>, derivedJson: Map<string, string> } | undefined} */
  #readCache;

  /** @param {SwiftSimSqliteDatabase} database */
  constructor(database) {
    this.#database = database;
    this.#dataVersionStmt = database.prepare("PRAGMA data_version");
    this.#totalChangesStmt = database.prepare("SELECT total_changes() AS tc");
    this.#readBuilds = database.prepare(
      "SELECT id, record_json FROM device_builds ORDER BY created_at DESC, id",
    );
    this.#getBuild = database.prepare("SELECT record_json FROM device_builds WHERE id = ?");
    this.#readApps = database.prepare("SELECT id, record_json FROM device_app_state ORDER BY id");
    this.#readArtifactJobs = database.prepare(
      "SELECT id, record_json FROM artifact_cleanup_jobs ORDER BY created_at, id",
    );
    this.#readDeliveryJobs = database.prepare(
      "SELECT id, record_json FROM delivery_reference_cleanup_jobs ORDER BY created_at, id",
    );
    this.#deleteDeliveryJobByID = database.prepare(
      "DELETE FROM delivery_reference_cleanup_jobs WHERE id = ?",
    );
    this.#deleteArtifactJobByID = database.prepare(
      "DELETE FROM artifact_cleanup_jobs WHERE id = ?",
    );
    this.#deleteAppByID = database.prepare("DELETE FROM device_app_state WHERE id = ?");
    this.#deleteBuildByID = database.prepare("DELETE FROM device_builds WHERE id = ?");
    this.#upsertBuild = database.prepare(`INSERT OR REPLACE INTO device_builds(
      id, revision, app_identity, state, created_at, updated_at, record_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    this.#upsertApp = database.prepare(
      "INSERT OR REPLACE INTO device_app_state(id, archived_at, record_json) VALUES (?, ?, ?)",
    );
    this.#upsertArtifactJob = database.prepare(`INSERT OR REPLACE INTO artifact_cleanup_jobs(
      id, build_id, root, created_at, next_attempt_at, attempts, record_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    this.#upsertDeliveryJob =
      database.prepare(`INSERT OR REPLACE INTO delivery_reference_cleanup_jobs(
      id, build_id, generation, reference_id, created_at, next_attempt_at, attempts, record_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  }

  /** @returns {DeviceBuildStateSnapshot} */
  read() {
    return normalizeDeviceBuildStateSnapshot(this.#readUnlocked().snapshot, { clone: false });
  }

  /** @param {unknown} id */
  getBuildWithRecovery(id) {
    if (typeof id !== "string" || id.length === 0) return undefined;
    const row = this.#getBuild.get(id);
    if (!row) return undefined;
    const parsed = normalizeDeviceBuildRecord(parseJSONRow(row), { clone: false });
    if (!recoverSingleBuildRenewal(parsed, Date.now())) {
      return parsed;
    }
    return this.#database.transaction(() => {
      const currentRow = this.#getBuild.get(id);
      if (!currentRow) return undefined;
      const current = normalizeDeviceBuildRecord(parseJSONRow(currentRow), { clone: false });
      if (recoverSingleBuildRenewal(current, Date.now())) {
        this.#readCache = undefined;
        const validated = normalizeDeviceBuildRecord(current, { clone: false });
        this.#upsertBuild.run(
          validated.id,
          validated.revision,
          validated.app?.identity || "",
          validated.state,
          validated.createdAt,
          validated.updatedAt,
          JSON.stringify(validated),
        );
        return validated;
      }
      return current;
    });
  }

  /**
   * Preserve the production store's read-side stale-renewal recovery without
   * turning the legacy JSON file back into a second durable writer.
   * @template T
   * @param {(state: ReturnType<typeof snapshotToMutableState>) => T} operation
   * @returns {T}
   */
  readWithRecovery(operation) {
    if (typeof operation !== "function" || operation.constructor?.name === "AsyncFunction") {
      throw new TypeError("Device-build SQLite read must be synchronous.");
    }
    const dataVersion = Number(this.#dataVersionStmt.get()?.data_version ?? -1);
    const totalChanges = Number(this.#totalChangesStmt.get()?.tc ?? -1);
    const now = Date.now();
    if (
      this.#readCache &&
      this.#readCache.dataVersion === dataVersion &&
      this.#readCache.totalChanges === totalChanges &&
      now < this.#readCache.nextExpiryAt
    ) {
      return readFromCache(this.#readCache, operation);
    }
    const { snapshot } = this.#readUnlocked();
    const state = snapshotToMutableState(
      normalizeDeviceBuildStateSnapshot(snapshot, { clone: false }),
      { clone: false },
    );
    if (!recoverStaleRenewals(state.builds)) {
      const nextExpiryAt = earliestBuildExpiry(state.builds);
      const afterVersion = Number(this.#dataVersionStmt.get()?.data_version ?? -1);
      const afterChanges = Number(this.#totalChangesStmt.get()?.tc ?? -1);
      if (afterVersion === dataVersion && afterChanges === totalChanges && now < nextExpiryAt) {
        this.#readCache = {
          dataVersion,
          totalChanges,
          nextExpiryAt,
          state,
          derivedJson: new Map(),
        };
        return readFromCache(this.#readCache, operation);
      }
      return operation(state);
    }
    this.#readCache = undefined;
    return this.#database.transaction(() => {
      const fresh = this.#readUnlocked();
      const lockedState = snapshotToMutableState(
        normalizeDeviceBuildStateSnapshot(fresh.snapshot, { clone: false }),
        { clone: false },
      );
      const changed = recoverStaleRenewals(lockedState.builds);
      const result = operation(lockedState);
      if (changed) {
        this.#syncUnlocked(fresh.raw, mutableStateToSnapshot(lockedState));
      }
      return structuredClone(result);
    });
  }

  runMaintenance() {
    const { snapshot } = this.#readUnlocked();
    const probe = snapshotToMutableState(
      normalizeDeviceBuildStateSnapshot(snapshot, { clone: false }),
      { clone: false },
    );
    if (!recoverStaleRenewals(probe.builds)) return false;
    this.#readCache = undefined;
    return this.#database.transaction(() => {
      const fresh = this.#readUnlocked();
      const state = snapshotToMutableState(
        normalizeDeviceBuildStateSnapshot(fresh.snapshot, { clone: false }),
        { clone: false },
      );
      const changed = recoverStaleRenewals(state.builds);
      if (changed) this.#syncUnlocked(fresh.raw, mutableStateToSnapshot(state));
      return changed;
    });
  }

  /**
   * @template T
   * @param {(state: ReturnType<typeof snapshotToMutableState>) => T} operation
   * @returns {T}
   */
  mutate(operation) {
    return this.mutateWithSnapshot(operation).result;
  }

  /**
   * @template T
   * @param {(state: ReturnType<typeof snapshotToMutableState>) => T} operation
   * @returns {{ result: T, snapshot: DeviceBuildStateSnapshot }}
   */
  mutateWithSnapshot(operation) {
    if (typeof operation !== "function" || operation.constructor?.name === "AsyncFunction") {
      throw new TypeError("Device-build SQLite mutation must be synchronous.");
    }
    return this.#database.transaction(() => {
      const fresh = this.#readUnlocked();
      const state = snapshotToMutableState(
        normalizeDeviceBuildStateSnapshot(fresh.snapshot, { clone: false }),
        { clone: false },
      );
      recoverStaleRenewals(state.builds);
      const result = operation(state);
      if (result && typeof (/** @type {any} */ (result).then) === "function") {
        throw new Error("Device-build SQLite mutation must complete synchronously.");
      }
      const snapshot = mutableStateToSnapshot(state);
      this.#readCache = undefined;
      this.#syncUnlocked(fresh.raw, snapshot);
      return { result: structuredClone(result), snapshot };
    });
  }

  #readUnlocked() {
    const buildRows = readRawTable(this.#readBuilds.all());
    const appRows = readRawTable(this.#readApps.all());
    const artifactRows = readRawTable(this.#readArtifactJobs.all());
    const deliveryRows = readRawTable(this.#readDeliveryJobs.all());
    return {
      snapshot: {
        builds: buildRows.records,
        apps: appRows.records,
        artifactCleanupJobs: artifactRows.records,
        deliveryReferenceCleanupJobs: deliveryRows.records,
      },
      raw: {
        builds: buildRows.rawByID,
        apps: appRows.rawByID,
        artifactCleanupJobs: artifactRows.rawByID,
        deliveryReferenceCleanupJobs: deliveryRows.rawByID,
      },
    };
  }

  /**
   * @param {{
   *   builds: Map<string, string>,
   *   apps: Map<string, string>,
   *   artifactCleanupJobs: Map<string, string>,
   *   deliveryReferenceCleanupJobs: Map<string, string>,
   * }} previousRaw
   * @param {DeviceBuildStateSnapshot} normalized
   */
  #syncUnlocked(previousRaw, normalized) {
    syncTableDiff(
      previousRaw.deliveryReferenceCleanupJobs,
      normalized.deliveryReferenceCleanupJobs,
      (id) => this.#deleteDeliveryJobByID.run(id),
      (job, json) =>
        this.#upsertDeliveryJob.run(
          job.id,
          job.buildId || "",
          job.generation,
          job.referenceID,
          job.createdAt,
          job.nextAttemptAt || "",
          job.attempts,
          json,
        ),
    );
    syncTableDiff(
      previousRaw.artifactCleanupJobs,
      normalized.artifactCleanupJobs,
      (id) => this.#deleteArtifactJobByID.run(id),
      (job, json) =>
        this.#upsertArtifactJob.run(
          job.id,
          job.buildId || "",
          job.root,
          job.createdAt,
          job.nextAttemptAt || "",
          job.attempts,
          json,
        ),
    );
    syncTableDiff(
      previousRaw.apps,
      normalized.apps,
      (id) => this.#deleteAppByID.run(id),
      (app, json) => this.#upsertApp.run(app.id, app.archivedAt || "", json),
    );
    syncTableDiff(
      previousRaw.builds,
      normalized.builds,
      (id) => this.#deleteBuildByID.run(id),
      (build, json) =>
        this.#upsertBuild.run(
          build.id,
          build.revision,
          build.app?.identity || "",
          build.state,
          build.createdAt,
          build.updatedAt,
          json,
        ),
    );
  }
}

/**
 * Reuse the production DeviceBuildStore prototype without invoking its legacy
 * JSON constructor. This is important: constructor-time cleanup/compaction is
 * not allowed to touch the legacy authority after the global selector commits.
 *
 * @param {{ database: SwiftSimSqliteDatabase, legacyPath: string, maintenance?: boolean }} options
 * @returns {DeviceBuildStore}
 */
export function createSqliteDeviceBuildStore({ database, legacyPath, maintenance = true }) {
  if (typeof legacyPath !== "string" || !legacyPath) {
    throw new TypeError("SQLite device-build store requires the legacy path for artifact layout.");
  }
  const repository = new SqliteDeviceBuildMutationRepository(database);
  const store = /** @type {DeviceBuildStore} */ (Object.create(DeviceBuildStore.prototype));
  store.path = legacyPath;
  store.lockPath = `${legacyPath}.lock`;
  store.builds = new Map();
  store.apps = new Map();
  store.artifactCleanupJobs = new Map();
  store.deliveryReferenceCleanupJobs = new Map();
  store.maintenanceEnabled = Boolean(maintenance);

  store.readState = () => snapshotToMutableState(repository.read(), { clone: false });
  store.writeState = () => {
    throw new Error("Legacy device-build JSON writes are disabled under SQLite authority.");
  };
  store.withLock = (operation) => {
    if (typeof operation !== "function") throw new TypeError("Device-build operation is required.");
    return operation();
  };
  store.withTransaction = (operation) => {
    const { result, snapshot } = repository.mutateWithSnapshot(operation);
    store.applyState(snapshotToMutableState(snapshot, { clone: false }));
    return result;
  };
  store.get = (id) => repository.getBuildWithRecovery(id);
  store.readOnly = (operation) => repository.readWithRecovery(operation);
  store.runMaintenance = () => {
    const changed = repository.runMaintenance();
    if (changed) store.applyState(snapshotToMutableState(repository.read(), { clone: false }));
    return changed;
  };

  store.load();
  return store;
}

/** @param {unknown[]} rows */
function readRawTable(rows) {
  const records = [];
  /** @type {Map<string, string>} */
  const rawByID = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error("SQLite returned an invalid device-build row.");
    }
    const raw = /** @type {Record<string, unknown>} */ (row).record_json;
    if (typeof raw !== "string") throw new Error("SQLite device-build row is missing record_json.");
    const parsed = JSON.parse(raw);
    records.push(parsed);
    const id = /** @type {Record<string, unknown>} */ (row).id;
    if (typeof id === "string") rawByID.set(id, raw);
  }
  return { records, rawByID };
}

/**
 * @template {{ id: string }} T
 * @param {Map<string, string>} previousRaw
 * @param {readonly T[]} nextRecords
 * @param {(id: string) => void} deleteByID
 * @param {(record: T, json: string) => void} upsert
 */
function syncTableDiff(previousRaw, nextRecords, deleteByID, upsert) {
  /** @type {Set<string>} */
  const nextIDs = new Set();
  for (const record of nextRecords) {
    nextIDs.add(record.id);
    const json = JSON.stringify(record);
    if (previousRaw.get(record.id) !== json) {
      upsert(record, json);
    }
  }
  for (const existingID of previousRaw.keys()) {
    if (!nextIDs.has(existingID)) {
      deleteByID(existingID);
    }
  }
}

/**
 * @param {DeviceBuildStateSnapshot} snapshot
 * @param {{ clone?: boolean }} [options]
 */
function snapshotToMutableState(snapshot, { clone = true } = {}) {
  const maybeClone = /** @type {<T>(record: T) => T} */ (
    clone ? (record) => structuredClone(record) : (record) => record
  );
  return {
    builds: new Map(snapshot.builds.map((record) => [record.id, maybeClone(record)])),
    apps: new Map(snapshot.apps.map((record) => [record.id, maybeClone(record)])),
    artifactCleanupJobs: new Map(
      snapshot.artifactCleanupJobs.map((record) => [record.id, maybeClone(record)]),
    ),
    deliveryReferenceCleanupJobs: new Map(
      snapshot.deliveryReferenceCleanupJobs.map((record) => [record.id, maybeClone(record)]),
    ),
    needsCompaction: false,
  };
}

/** @param {ReturnType<typeof snapshotToMutableState>} state @returns {DeviceBuildStateSnapshot} */
function mutableStateToSnapshot(state) {
  return normalizeDeviceBuildStateSnapshot(
    {
      builds: [...state.builds.values()],
      apps: [...state.apps.values()],
      artifactCleanupJobs: [...state.artifactCleanupJobs.values()],
      deliveryReferenceCleanupJobs: [...state.deliveryReferenceCleanupJobs.values()],
    },
    { clone: false },
  );
}

/** @param {unknown} row */
function parseJSONRow(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("SQLite returned an invalid device-build row.");
  }
  const raw = /** @type {Record<string, unknown>} */ (row).record_json;
  if (typeof raw !== "string") throw new Error("SQLite device-build row is missing record_json.");
  return JSON.parse(raw);
}

/** @param {any} build @param {number} now */
function recoverSingleBuildRenewal(build, now) {
  let changed = false;
  if (Array.isArray(build.capabilities) && build.capabilities.length > 0) {
    const normalizedCapabilities = normalizeCapabilities(build.capabilities, now);
    if (JSON.stringify(normalizedCapabilities) !== JSON.stringify(build.capabilities)) {
      build.capabilities = normalizedCapabilities;
      changed = true;
    }
  } else if (build.capabilities !== undefined && !Array.isArray(build.capabilities)) {
    build.capabilities = [];
    changed = true;
  }
  if (!build.pendingRenewal) return changed;
  const deadline = Date.parse(build.pendingRenewal?.deadlineAt || "");
  if (Number.isFinite(deadline) && deadline > now) return changed;
  delete build.pendingRenewal;
  touchBuild(build);
  return true;
}

/**
 * @template T
 * @param {{ state: ReturnType<typeof snapshotToMutableState>, derivedJson: Map<string, string> }} cache
 * @param {((state: ReturnType<typeof snapshotToMutableState>) => T) & { detachedResult?: boolean, cacheKey?: string }} operation
 * @returns {T}
 */
function readFromCache(cache, operation) {
  if (operation.detachedResult) return operation(cache.state);
  if (operation.cacheKey) {
    let encoded = cache.derivedJson.get(operation.cacheKey);
    if (encoded === undefined) {
      encoded = JSON.stringify(operation(cache.state));
      cache.derivedJson.set(operation.cacheKey, encoded);
    }
    return JSON.parse(encoded);
  }
  return structuredClone(operation(cache.state));
}

/** @param {Map<string, any>} builds */
function earliestBuildExpiry(builds) {
  let next = Infinity;
  for (const build of builds.values()) {
    if (build.pendingRenewal) {
      const deadline = Date.parse(build.pendingRenewal?.deadlineAt || "");
      if (!Number.isFinite(deadline)) return -Infinity;
      if (deadline < next) next = deadline;
    }
    if (Array.isArray(build.capabilities)) {
      for (const capability of build.capabilities) {
        const expiresAt = Date.parse(capability?.expiresAt || "");
        if (!Number.isFinite(expiresAt)) return -Infinity;
        if (expiresAt < next) next = expiresAt;
      }
    }
  }
  return next;
}

/** @param {Map<string, any>} builds */
function recoverStaleRenewals(builds) {
  const now = Date.now();
  let changed = false;
  for (const build of builds.values()) {
    if (recoverSingleBuildRenewal(build, now)) changed = true;
  }
  return changed;
}

/** @param {unknown} capabilities @param {number} [now] */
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
    const expiresAt = Date.parse(normalized.expiresAt);
    if (!normalized.token || !Number.isFinite(expiresAt) || expiresAt <= now) continue;
    byToken.set(normalized.token, normalized);
  }
  return [...byToken.values()].sort(
    (left, right) => Date.parse(left.expiresAt) - Date.parse(right.expiresAt),
  );
}

/** @param {any} build */
function touchBuild(build) {
  build.revision = Number(build.revision || 0) + 1;
  build.updatedAt = new Date().toISOString();
}
