// @ts-check

import { createHash, randomBytes } from "node:crypto";

/** @typedef {import("./swiftSimSqliteDatabase.js").SwiftSimSqliteDatabase} SwiftSimSqliteDatabase */

export const PHASE4_AUTHORITY_MODES = Object.freeze({
  legacy: "legacy",
  preparing: "preparing",
  sqliteRollback: "sqlite-rollback",
  rollbackPreparing: "rollback-preparing",
  sqliteFinal: "sqlite-final",
});

export class SqlitePhase4AuthorityRepository {
  /** @type {SwiftSimSqliteDatabase} */
  #database;
  #readStatement;
  #legacyEpochReadStatement;
  #prepareStatement;
  #cancelStatement;
  #activateStatement;
  #beginRollbackStatement;
  #rollbackStatement;
  /** @type {Record<string, unknown> | undefined} */
  #cachedRawRow;
  /** @type {ReturnType<typeof parseAuthorityRow> | undefined} */
  #cachedState;

  /** @param {SwiftSimSqliteDatabase} database */
  constructor(database) {
    this.#database = database;
    this.#legacyEpochReadStatement = database.prepare(
      "SELECT cutover_epoch FROM phase4_authority_state WHERE singleton = 1",
    );
    this.#readStatement = database.prepare(`SELECT
      storage_version, mode, revision, cutover_epoch, preparation_id,
      evidence_hash, evidence_json, prepared_at, cutover_at,
      rollback_expires_at, finalized_at, updated_at
    FROM phase4_authority_state WHERE singleton = 1`);
    this.#prepareStatement = database.prepare(`UPDATE phase4_authority_state SET
      mode = 'preparing',
      revision = ?,
      preparation_id = ?,
      evidence_hash = ?,
      evidence_json = ?,
      prepared_at = ?,
      cutover_at = NULL,
      rollback_expires_at = NULL,
      finalized_at = NULL,
      updated_at = ?
    WHERE singleton = 1 AND mode = 'legacy' AND revision = ?`);
    this.#cancelStatement = database.prepare(`UPDATE phase4_authority_state SET
      mode = 'legacy',
      revision = ?,
      preparation_id = NULL,
      evidence_hash = NULL,
      evidence_json = NULL,
      prepared_at = NULL,
      cutover_at = NULL,
      rollback_expires_at = NULL,
      finalized_at = NULL,
      updated_at = ?
    WHERE singleton = 1 AND mode = 'preparing' AND revision = ? AND preparation_id = ?`);
    this.#activateStatement = database.prepare(`UPDATE phase4_authority_state SET
      mode = 'sqlite-rollback',
      revision = ?,
      cutover_epoch = ?,
      cutover_at = ?,
      rollback_expires_at = ?,
      updated_at = ?
    WHERE singleton = 1 AND mode = 'preparing' AND revision = ? AND preparation_id = ? AND evidence_hash = ?`);
    this.#beginRollbackStatement = database.prepare(`UPDATE phase4_authority_state SET
      mode = 'rollback-preparing',
      revision = ?,
      updated_at = ?
    WHERE singleton = 1 AND mode = 'sqlite-rollback' AND revision = ? AND cutover_epoch = ?`);
    this.#rollbackStatement = database.prepare(`UPDATE phase4_authority_state SET
      mode = 'legacy',
      revision = ?,
      cutover_epoch = 0,
      preparation_id = NULL,
      evidence_hash = NULL,
      evidence_json = NULL,
      prepared_at = NULL,
      cutover_at = NULL,
      rollback_expires_at = NULL,
      finalized_at = NULL,
      updated_at = ?
    WHERE singleton = 1 AND mode = 'rollback-preparing' AND revision = ? AND cutover_epoch = ?`);
  }

  getState() {
    const row = this.#readStatement.get();
    if (this.#cachedState && sameRawAuthorityRow(this.#cachedRawRow, row)) {
      return this.#cachedState;
    }
    const parsed = parseAuthorityRow(row);
    this.#cachedRawRow = /** @type {Record<string, unknown>} */ (row);
    this.#cachedState = parsed;
    return parsed;
  }

  /**
   * Legacy/preparing rows are epoch-0 by contract. This read is separate so a
   * repository-level transition never depends on the stricter getState parser
   * while still proving the durable epoch boundary before changing mode.
   */
  readLegacyEpoch() {
    const row = this.#legacyEpochReadStatement.get();
    const value = /** @type {Record<string, unknown> | undefined} */ (row);
    return value ? Number(value.cutover_epoch || 0) : 0;
  }

  /**
   * Preparation is idempotent for byte-identical evidence. A restart can call
   * it again without creating a new epoch or widening the authority window.
   *
   * @param {{ expectedRevision: number, evidence: unknown, preparationID?: string, now?: string }} input
   */
  beginPreparation(input) {
    const now = timestamp(input.now ?? new Date().toISOString(), "Phase-4 preparation time");
    const evidenceJSON = canonicalJSONString(input.evidence);
    const evidenceHash = sha256(evidenceJSON);
    const preparationID = input.preparationID
      ? digest(input.preparationID, "Phase-4 preparation id")
      : sha256(`${evidenceHash}\0${randomBytes(32).toString("hex")}`);
    const expectedRevision = revision(input.expectedRevision, "Phase-4 expected revision");

    return this.#database.transaction(() => {
      const state = this.getState();
      if (state.mode === PHASE4_AUTHORITY_MODES.preparing) {
        if (state.revision !== expectedRevision) staleRevision(expectedRevision, state.revision);
        if (state.evidenceHash !== evidenceHash || state.preparationID !== preparationID) {
          throw new Error(
            "Phase-4 preparation already exists with different evidence or identity.",
          );
        }
        return state;
      }
      if (state.mode !== PHASE4_AUTHORITY_MODES.legacy) {
        throw new Error(`Phase-4 preparation requires legacy authority, found ${state.mode}.`);
      }
      if (state.revision !== expectedRevision) staleRevision(expectedRevision, state.revision);
      const nextRevision = state.revision + 1;
      const result = this.#prepareStatement.run(
        nextRevision,
        preparationID,
        evidenceHash,
        evidenceJSON,
        now,
        now,
        state.revision,
      );
      if (Number(result.changes) !== 1)
        throw new Error("Phase-4 preparation lost its revision fence.");
      return this.getState();
    });
  }

  /**
   * Cancel only an uncommitted preparation. Product authority remains legacy
   * throughout, making this safe to resume after a stale-source rejection.
   * @param {{ expectedRevision: number, preparationID: string, now?: string }} input
   */
  cancelPreparation(input) {
    const expectedRevision = revision(input.expectedRevision, "Phase-4 expected revision");
    const preparationID = digest(input.preparationID, "Phase-4 preparation id");
    const now = timestamp(input.now ?? new Date().toISOString(), "Phase-4 cancellation time");
    return this.#database.transaction(() => {
      const state = this.getState();
      if (state.mode === PHASE4_AUTHORITY_MODES.legacy) return state;
      if (state.mode !== PHASE4_AUTHORITY_MODES.preparing) {
        throw new Error(`Phase-4 preparation cannot be cancelled from ${state.mode}.`);
      }
      if (state.revision !== expectedRevision) staleRevision(expectedRevision, state.revision);
      if (state.preparationID !== preparationID) {
        throw new Error("Phase-4 preparation id does not match the active preparation.");
      }
      const result = this.#cancelStatement.run(
        state.revision + 1,
        now,
        state.revision,
        preparationID,
      );
      if (Number(result.changes) !== 1) {
        throw new Error("Phase-4 preparation cancellation lost its revision fence.");
      }
      return this.getState();
    });
  }

  /**
   * The optional callback runs inside the exact same BEGIN IMMEDIATE/COMMIT as
   * the global selector update. It is used only for domain-local fence rows
   * (pairing); it may not start another SQLite transaction.
   *
   * @param {{
   *   expectedRevision: number,
   *   preparationID: string,
   *   evidenceHash: string,
   *   rollbackExpiresAt: string,
   *   now?: string,
   *   beforeSelectorCommit?: (input: { cutoverEpoch: number, cutoverAt: string, rollbackExpiresAt: string }) => void,
   * }} input
   */
  activateSqliteRollback(input) {
    const expectedRevision = revision(input.expectedRevision, "Phase-4 expected revision");
    const preparationID = digest(input.preparationID, "Phase-4 preparation id");
    const evidenceHash = digest(input.evidenceHash, "Phase-4 evidence hash");
    const cutoverAt = timestamp(input.now ?? new Date().toISOString(), "Phase-4 cutover time");
    const rollbackExpiresAt = timestamp(input.rollbackExpiresAt, "Phase-4 rollback expiry");
    if (Date.parse(rollbackExpiresAt) <= Date.parse(cutoverAt)) {
      throw new Error("Phase-4 rollback expiry must be after cutover time.");
    }

    return this.#database.transaction(() => {
      const state = this.getState();
      if (state.mode !== PHASE4_AUTHORITY_MODES.preparing) {
        throw new Error(`Phase-4 activation requires preparing authority, found ${state.mode}.`);
      }
      if (state.revision !== expectedRevision) staleRevision(expectedRevision, state.revision);
      if (state.preparationID !== preparationID || state.evidenceHash !== evidenceHash) {
        throw new Error("Phase-4 activation evidence does not match the prepared epoch.");
      }
      const cutoverEpoch = state.cutoverEpoch + 1;
      input.beforeSelectorCommit?.({ cutoverEpoch, cutoverAt, rollbackExpiresAt });
      const nextRevision = state.revision + 1;
      const result = this.#activateStatement.run(
        nextRevision,
        cutoverEpoch,
        cutoverAt,
        rollbackExpiresAt,
        cutoverAt,
        state.revision,
        preparationID,
        evidenceHash,
      );
      if (Number(result.changes) !== 1)
        throw new Error("Phase-4 activation lost its revision fence.");
      return this.getState();
    });
  }

  /**
   * Persist the start of current-state rollback before any legacy export. The
   * product remains SQLite-authoritative in this mode. A crash can therefore
   * resume the same export without exposing partially republished legacy files.
   *
   * @param {{ expectedRevision: number, expectedCutoverEpoch: number, now?: string }} input
   */
  beginRollbackPreparation(input) {
    const expectedRevision = revision(input.expectedRevision, "Phase-4 expected revision");
    const expectedCutoverEpoch = revision(input.expectedCutoverEpoch, "Phase-4 cutover epoch");
    const now = timestamp(
      input.now ?? new Date().toISOString(),
      "Phase-4 rollback preparation time",
    );
    return this.#database.transaction(() => {
      const state = this.getState();
      if (state.cutoverEpoch !== expectedCutoverEpoch) {
        throw new Error(
          `Phase-4 rollback epoch is stale: expected ${expectedCutoverEpoch}, found ${state.cutoverEpoch}.`,
        );
      }
      if (state.mode === PHASE4_AUTHORITY_MODES.rollbackPreparing) {
        if (state.revision !== expectedRevision) staleRevision(expectedRevision, state.revision);
        if (!state.rollbackExpiresAt || Date.parse(now) >= Date.parse(state.rollbackExpiresAt)) {
          throw new Error("Phase-4 rollback window has expired.");
        }
        return state;
      }
      if (state.mode !== PHASE4_AUTHORITY_MODES.sqliteRollback) {
        throw new Error(
          `Phase-4 rollback preparation requires sqlite-rollback authority, found ${state.mode}.`,
        );
      }
      if (state.revision !== expectedRevision) staleRevision(expectedRevision, state.revision);
      if (!state.rollbackExpiresAt || Date.parse(now) >= Date.parse(state.rollbackExpiresAt)) {
        throw new Error("Phase-4 rollback window has expired.");
      }
      const result = this.#beginRollbackStatement.run(
        state.revision + 1,
        now,
        state.revision,
        state.cutoverEpoch,
      );
      if (Number(result.changes) !== 1) {
        throw new Error("Phase-4 rollback preparation lost its revision/epoch fence.");
      }
      return this.getState();
    });
  }

  /**
   * The half-open rollback window is [cutoverAt, rollbackExpiresAt). Current
   * SQLite data must already have been exported and verified before this call.
   *
   * @param {{
   *   expectedRevision: number,
   *   expectedCutoverEpoch: number,
   *   now?: string,
   *   beforeSelectorCommit?: (input: { cutoverEpoch: number }) => void,
   * }} input
   */
  rollbackToLegacy(input) {
    const expectedRevision = revision(input.expectedRevision, "Phase-4 expected revision");
    const expectedCutoverEpoch = revision(input.expectedCutoverEpoch, "Phase-4 cutover epoch");
    const now = timestamp(input.now ?? new Date().toISOString(), "Phase-4 rollback time");

    return this.#database.transaction(() => {
      const state = this.getState();
      if (state.mode !== PHASE4_AUTHORITY_MODES.rollbackPreparing) {
        throw new Error(
          `Phase-4 rollback commit requires rollback-preparing authority, found ${state.mode}.`,
        );
      }
      if (state.revision !== expectedRevision) staleRevision(expectedRevision, state.revision);
      if (state.cutoverEpoch !== expectedCutoverEpoch) {
        throw new Error(
          `Phase-4 rollback epoch is stale: expected ${expectedCutoverEpoch}, found ${state.cutoverEpoch}.`,
        );
      }
      if (!state.rollbackExpiresAt || Date.parse(now) >= Date.parse(state.rollbackExpiresAt)) {
        throw new Error("Phase-4 rollback window has expired.");
      }
      input.beforeSelectorCommit?.({ cutoverEpoch: state.cutoverEpoch });
      const nextRevision = state.revision + 1;
      const result = this.#rollbackStatement.run(
        nextRevision,
        now,
        state.revision,
        state.cutoverEpoch,
      );
      if (Number(result.changes) !== 1)
        throw new Error("Phase-4 rollback lost its revision fence.");
      return this.getState();
    });
  }
}

/** @param {unknown} row */
function parseAuthorityRow(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("Phase-4 authority state is missing.");
  }
  const value = /** @type {Record<string, unknown>} */ (row);
  if (value.storage_version !== 1) {
    throw new Error("Phase-4 storage version must be exactly 1.");
  }
  const mode = String(value.mode || "");
  if (
    mode !== PHASE4_AUTHORITY_MODES.legacy &&
    mode !== PHASE4_AUTHORITY_MODES.preparing &&
    mode !== PHASE4_AUTHORITY_MODES.sqliteRollback &&
    mode !== PHASE4_AUTHORITY_MODES.rollbackPreparing &&
    mode !== PHASE4_AUTHORITY_MODES.sqliteFinal
  ) {
    throw new Error(`Phase-4 authority state has invalid mode ${mode || "<empty>"}.`);
  }
  const cutoverEpoch = revision(value.cutover_epoch, "Phase-4 cutover epoch");
  const legacyEpochMode =
    mode === PHASE4_AUTHORITY_MODES.legacy || mode === PHASE4_AUTHORITY_MODES.preparing;
  const sqliteAuthoritativeMode =
    mode === PHASE4_AUTHORITY_MODES.sqliteRollback ||
    mode === PHASE4_AUTHORITY_MODES.rollbackPreparing ||
    mode === PHASE4_AUTHORITY_MODES.sqliteFinal;
  if (legacyEpochMode && cutoverEpoch !== 0) {
    throw new Error(
      `Phase-4 authority mode ${mode} requires a pre-cutover epoch of 0, found ${cutoverEpoch}.`,
    );
  }
  if (sqliteAuthoritativeMode && cutoverEpoch === 0) {
    throw new Error(`Phase-4 authority mode ${mode} requires a positive cutover epoch, found 0.`);
  }
  const preparationID = nullableString(value.preparation_id);
  const evidenceHash = nullableString(value.evidence_hash);
  const evidenceJSON = nullableString(value.evidence_json);
  const preparedAt = nullableTimestamp(value.prepared_at, "Phase-4 preparation time");
  const cutoverAt = nullableTimestamp(value.cutover_at, "Phase-4 cutover time");
  const rollbackExpiresAt = nullableTimestamp(value.rollback_expires_at, "Phase-4 rollback expiry");
  const finalizedAt = nullableTimestamp(value.finalized_at, "Phase-4 finalization time");
  const updatedAt = timestamp(value.updated_at, "Phase-4 update time");
  requireModeLayout({
    mode,
    preparationID,
    evidenceHash,
    evidenceJSON,
    preparedAt,
    cutoverAt,
    rollbackExpiresAt,
    finalizedAt,
    updatedAt,
  });
  if (preparationID !== null) digest(preparationID, "Phase-4 preparation id");
  if (evidenceHash !== null) digest(evidenceHash, "Phase-4 evidence hash");
  let evidence = null;
  if (evidenceJSON !== null) {
    try {
      evidence = JSON.parse(evidenceJSON);
    } catch {
      throw new Error("Phase-4 preparation evidence is malformed.");
    }
    const canonical = canonicalJSONString(evidence);
    if (evidenceJSON !== canonical || sha256(canonical) !== evidenceHash) {
      throw new Error("Phase-4 preparation evidence does not match its canonical SHA-256 hash.");
    }
    deepFreezeValue(evidence);
  }
  return Object.freeze({
    storageVersion: 1,
    mode,
    revision: revision(value.revision, "Phase-4 authority revision"),
    cutoverEpoch,
    preparationID,
    evidenceHash,
    evidence,
    preparedAt,
    cutoverAt,
    rollbackExpiresAt,
    finalizedAt,
    updatedAt,
  });
}

/**
 * @param {Record<string, unknown> | undefined} previous
 * @param {unknown} current
 */
function sameRawAuthorityRow(previous, current) {
  if (!previous || !current || typeof current !== "object" || Array.isArray(current)) return false;
  const row = /** @type {Record<string, unknown>} */ (current);
  return (
    previous.storage_version === row.storage_version &&
    previous.mode === row.mode &&
    previous.revision === row.revision &&
    previous.cutover_epoch === row.cutover_epoch &&
    previous.preparation_id === row.preparation_id &&
    previous.evidence_hash === row.evidence_hash &&
    previous.evidence_json === row.evidence_json &&
    previous.prepared_at === row.prepared_at &&
    previous.cutover_at === row.cutover_at &&
    previous.rollback_expires_at === row.rollback_expires_at &&
    previous.finalized_at === row.finalized_at &&
    previous.updated_at === row.updated_at
  );
}

/** @param {unknown} value */
function deepFreezeValue(value) {
  if (!value || typeof value !== "object") return;
  if (Object.isFrozen(value)) return;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeValue(item);
    return;
  }
  for (const child of Object.values(value)) deepFreezeValue(child);
}

/**
 * @param {{
 *   mode: string,
 *   preparationID: string | null,
 *   evidenceHash: string | null,
 *   evidenceJSON: string | null,
 *   preparedAt: string | null,
 *   cutoverAt: string | null,
 *   rollbackExpiresAt: string | null,
 *   finalizedAt: string | null,
 *   updatedAt: string,
 * }} input
 */
function requireModeLayout(input) {
  const {
    mode,
    preparationID,
    evidenceHash,
    evidenceJSON,
    preparedAt,
    cutoverAt,
    rollbackExpiresAt,
    finalizedAt,
    updatedAt,
  } = input;
  const preparedFields =
    preparationID !== null && evidenceHash !== null && evidenceJSON !== null && preparedAt !== null;
  if (mode === PHASE4_AUTHORITY_MODES.legacy) {
    if (
      preparationID !== null ||
      evidenceHash !== null ||
      evidenceJSON !== null ||
      preparedAt !== null ||
      cutoverAt !== null ||
      rollbackExpiresAt !== null ||
      finalizedAt !== null
    ) {
      throw new Error("Phase-4 legacy authority row contains transition evidence.");
    }
    return;
  }
  if (preparedAt !== null && Date.parse(updatedAt) < Date.parse(preparedAt)) {
    throw new Error("Phase-4 update time precedes preparation time.");
  }
  if (mode === PHASE4_AUTHORITY_MODES.preparing) {
    if (
      !preparedFields ||
      cutoverAt !== null ||
      rollbackExpiresAt !== null ||
      finalizedAt !== null
    ) {
      throw new Error("Phase-4 preparing authority row has an invalid transition layout.");
    }
    return;
  }
  if (
    mode === PHASE4_AUTHORITY_MODES.sqliteRollback ||
    mode === PHASE4_AUTHORITY_MODES.rollbackPreparing
  ) {
    if (
      !preparedFields ||
      cutoverAt === null ||
      rollbackExpiresAt === null ||
      finalizedAt !== null ||
      Date.parse(cutoverAt) < Date.parse(/** @type {string} */ (preparedAt)) ||
      Date.parse(updatedAt) < Date.parse(cutoverAt) ||
      Date.parse(updatedAt) >= Date.parse(rollbackExpiresAt) ||
      Date.parse(rollbackExpiresAt) <= Date.parse(cutoverAt)
    ) {
      throw new Error(`Phase-4 ${mode} authority row has an invalid rollback layout.`);
    }
    return;
  }
  if (mode === PHASE4_AUTHORITY_MODES.sqliteFinal) {
    if (
      !preparedFields ||
      cutoverAt === null ||
      rollbackExpiresAt === null ||
      finalizedAt === null ||
      Date.parse(cutoverAt) < Date.parse(/** @type {string} */ (preparedAt)) ||
      Date.parse(rollbackExpiresAt) <= Date.parse(cutoverAt) ||
      Date.parse(finalizedAt) < Date.parse(rollbackExpiresAt) ||
      Date.parse(updatedAt) < Date.parse(finalizedAt)
    ) {
      throw new Error("Phase-4 sqlite-final authority row has an invalid finalization layout.");
    }
  }
}

/** @param {unknown} value */
function canonicalJSONString(value) {
  return JSON.stringify(canonicalize(value));
}

/** @param {unknown} value @returns {unknown} */
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(/** @type {Record<string, unknown>} */ (value))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonicalize(nested)]),
    );
  }
  if (["string", "number", "boolean"].includes(typeof value) || value === null) return value;
  throw new Error("Phase-4 preparation evidence must be canonical JSON data.");
}

/** @param {string} value */
function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** @param {unknown} value @param {string} label */
function digest(value, label) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${label} must be a lowercase SHA-256 digest.`);
  }
  return value;
}

/** @param {unknown} value @param {string} label */
function timestamp(value, label) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${label} must be a valid timestamp.`);
  }
  const canonical = new Date(value).toISOString();
  if (value !== canonical) {
    throw new Error(`${label} must be a canonical UTC timestamp.`);
  }
  return canonical;
}

/** @param {unknown} value @param {string} label */
function revision(value, label) {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`${label} must be a non-negative safe integer.`);
  }
  return Number(value);
}

/** @param {unknown} value */
function nullableString(value) {
  if (value === null) return null;
  if (typeof value !== "string") throw new Error("Phase-4 authority text column is invalid.");
  return value;
}

/** @param {unknown} value @param {string} label */
function nullableTimestamp(value, label) {
  return value === null ? null : timestamp(value, label);
}

/** @param {number} expected @param {number} actual */
function staleRevision(expected, actual) {
  throw new Error(`Phase-4 authority revision is stale: expected ${expected}, found ${actual}.`);
}
