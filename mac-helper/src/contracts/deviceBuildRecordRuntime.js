// @ts-check

/** @typedef {import("./build.js").DeviceBuildRecord} DeviceBuildRecord */

const DEVICE_BUILD_STATES = new Set([
  "queued",
  "validating",
  "preparing",
  "archiving",
  "building",
  "exporting",
  "delivering",
  "ready",
  "failed",
]);
const INSTALLATION_STATES = new Set([
  "unknown",
  "requested",
  "not-installed",
  "different-version",
  "launch-confirmed",
  "verified",
]);

/**
 * Source-loadable runtime predicate mirroring the canonical DeviceBuildRecord
 * contract. Persistence modules use this predicate so the raw-source helper
 * does not depend on emitted-only TypeScript contract output.
 *
 * @param {unknown} value
 * @returns {value is DeviceBuildRecord}
 */
export function isDeviceBuildRecordRuntime(value) {
  if (!isRecord(value)) return false;
  if (
    !hasNonEmptyString(value, "id") ||
    !hasNonEmptyString(value, "token") ||
    !hasString(value, "tokenExpiredAt") ||
    !isNonNegativeInteger(value.revision) ||
    !hasString(value, "remoteBaseUrl") ||
    !isDelivery(value.delivery) ||
    !hasString(value, "project") ||
    !hasString(value, "workspace") ||
    !hasString(value, "scheme") ||
    !hasString(value, "configuration") ||
    !hasString(value, "exportMethod") ||
    typeof value.preserveData !== "boolean" ||
    !hasString(value, "createdAt") ||
    !hasString(value, "updatedAt") ||
    !isTTL(value.installTTLMinutes) ||
    !isTTL(value.ttlMinutes) ||
    value.ttlMinutes !== value.installTTLMinutes ||
    !hasString(value, "expiresAt") ||
    typeof value.state !== "string" ||
    !DEVICE_BUILD_STATES.has(value.state) ||
    !isApp(value.app) ||
    !isSigning(value.signing) ||
    !isInstallation(value.installation) ||
    !isArtifacts(value.artifacts) ||
    !isStringArray(value.logs) ||
    !optionalStringArray(value, "buildSettings") ||
    !optionalBoolean(value, "allowProvisioningUpdates") ||
    !optionalRecord(value, "control", isControl) ||
    !optionalRecord(value, "rebuild", isRebuild) ||
    !optionalRecord(value, "liveReload", isLiveReload) ||
    !optionalRecord(value, "pendingRenewal", isPendingRenewal)
  ) {
    return false;
  }
  return (
    !hasOwn(value, "capabilities") ||
    (Array.isArray(value.capabilities) && value.capabilities.every(isCapability))
  );
}

export const isDeviceBuildRecord = isDeviceBuildRecordRuntime;

/** @param {unknown} value */
function isDelivery(value) {
  return (
    isRecord(value) &&
    isDeliveryMode(value.mode) &&
    (value.provider === "user-configured" || value.provider === "cloudflare-quick-tunnel" ||
      value.provider === "cloudflare-managed-tunnel") &&
    hasString(value, "expiresAt") &&
    optionalString(value, "generation") &&
    optionalString(value, "referenceID")
  );
}

/** @param {unknown} value */
function isDeliveryMode(value) {
  return value === "custom" || value === "quick-tunnel" || value === "managed-tunnel";
}

/** @param {unknown} value */
function isApp(value) {
  return (
    isRecord(value) &&
    hasString(value, "identity") &&
    hasString(value, "name") &&
    hasString(value, "bundleIdentifier") &&
    hasString(value, "version") &&
    hasString(value, "build") &&
    hasString(value, "teamID")
  );
}

/** @param {unknown} value */
function isSigning(value) {
  return (
    isRecord(value) &&
    hasString(value, "style") &&
    hasString(value, "method") &&
    typeof value.deviceInstallable === "boolean" &&
    hasString(value, "updateSafe") &&
    isStringArray(value.warnings)
  );
}

/** @param {unknown} value */
function isInstallation(value) {
  return (
    isRecord(value) &&
    typeof value.state === "string" &&
    INSTALLATION_STATES.has(value.state) &&
    hasString(value, "requestedAt") &&
    hasString(value, "verifiedAt") &&
    hasString(value, "updatedAt") &&
    hasString(value, "verificationDeadlineAt") &&
    (value.source === undefined || value.source === "apple-device" || value.source === "live-client") &&
    ["launchConfirmedAt", "lastSeenAt", "launchFingerprint", "launchProcessFingerprint"].every((key) => value[key] === undefined || typeof value[key] === "string") &&
    (value.state !== "launch-confirmed" || (value.source === "live-client" && typeof value.launchConfirmedAt === "string" && Number.isFinite(Date.parse(value.launchConfirmedAt)) && typeof value.lastSeenAt === "string" && Number.isFinite(Date.parse(value.lastSeenAt)))) &&
    Array.isArray(value.devices) &&
    value.devices.every(isInstallationDevice)
  );
}

/** @param {unknown} value */
function isInstallationDevice(value) {
  return (
    isRecord(value) &&
    hasString(value, "name") &&
    hasString(value, "state") &&
    hasString(value, "version") &&
    hasString(value, "build")
  );
}

/** @param {unknown} value */
function isArtifacts(value) {
  return (
    isRecord(value) &&
    hasString(value, "root") &&
    hasString(value, "archivePath") &&
    hasString(value, "exportPath") &&
    hasString(value, "ipaPath") &&
    hasString(value, "manifestPath") &&
    optionalString(value, "resultBundlePath")
  );
}

/** @param {unknown} value */
function isCapability(value) {
  return (
    isRecord(value) &&
    hasNonEmptyString(value, "token") &&
    hasString(value, "expiresAt") &&
    hasString(value, "remoteBaseUrl") &&
    (value.delivery === null || isDelivery(value.delivery)) &&
    isTTL(value.installTTLMinutes) &&
    hasString(value, "createdAt")
  );
}

/** @param {unknown} value */
function isPendingRenewal(value) {
  if (!isRecord(value)) return false;
  return (
    optionalString(value, "id") &&
    hasNonEmptyString(value, "token") &&
    hasString(value, "createdAt") &&
    optionalString(value, "deadlineAt") &&
    isPendingRenewalPrevious(value.previous) &&
    (!hasOwn(value, "target") || isPendingRenewalTarget(value.target))
  );
}

/** @param {unknown} value */
function isPendingRenewalPrevious(value) {
  return (
    isRecord(value) &&
    hasString(value, "expiresAt") &&
    hasString(value, "remoteBaseUrl") &&
    (value.delivery === null || isDelivery(value.delivery)) &&
    (!hasOwn(value, "installTTLMinutes") || isTTL(value.installTTLMinutes))
  );
}

/** @param {unknown} value */
function isPendingRenewalTarget(value) {
  return (
    isRecord(value) &&
    isTTL(value.ttlMinutes) &&
    hasString(value, "remoteBaseUrl") &&
    isDeliveryMode(value.deliveryMode)
  );
}

/** @param {unknown} value */
function isControl(value) {
  return isRecord(value) && hasString(value, "cancelPath");
}

/** @param {unknown} value */
function isRebuild(value) {
  return (
    isRecord(value) &&
    hasString(value, "appID") &&
    hasString(value, "sourceBuildID") &&
    hasString(value, "idempotencyKey") &&
    hasString(value, "expectedBundleIdentifier") &&
    hasString(value, "expectedTeamID")
  );
}

/** @param {unknown} value */
function isLiveReload(value) {
  return (
    isRecord(value) &&
    optionalBoolean(value, "eligible") &&
    optionalBoolean(value, "engineReady") &&
    optionalBoolean(value, "compilerReady") &&
    optionalString(value, "error") &&
    optionalString(value, "host") &&
    optionalFiniteNumber(value, "capturedCompilations") &&
    optionalBoolean(value, "statePreserving") &&
    (!hasOwn(value, "capturedCompilations") || isNonNegativeInteger(value.capturedCompilations))
  );
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {Record<string, unknown>} record @param {string} key */
function hasOwn(record, key) {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** @param {Record<string, unknown>} record @param {string} key */
function hasString(record, key) {
  return hasOwn(record, key) && typeof record[key] === "string";
}

/** @param {Record<string, unknown>} record @param {string} key */
function hasNonEmptyString(record, key) {
  return typeof record[key] === "string" && record[key].length > 0;
}

/** @param {Record<string, unknown>} record @param {string} key */
function optionalString(record, key) {
  return !hasOwn(record, key) || typeof record[key] === "string";
}

/** @param {Record<string, unknown>} record @param {string} key */
function optionalBoolean(record, key) {
  return !hasOwn(record, key) || typeof record[key] === "boolean";
}

/** @param {Record<string, unknown>} record @param {string} key */
function optionalFiniteNumber(record, key) {
  return !hasOwn(record, key) || (typeof record[key] === "number" && Number.isFinite(record[key]));
}

/** @param {Record<string, unknown>} record @param {string} key */
function optionalStringArray(record, key) {
  return !hasOwn(record, key) || isStringArray(record[key]);
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @param {(value: unknown) => boolean} validator
 */
function optionalRecord(record, key, validator) {
  return !hasOwn(record, key) || (isRecord(record[key]) && validator(record[key]));
}

/** @param {unknown} value */
function isTTL(value) {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isFinite(value) &&
    value >= 5 &&
    value <= 120
  );
}

/** @param {unknown} value */
function isNonNegativeInteger(value) {
  return typeof value === "number" && Number.isInteger(value) && Number.isFinite(value) && value >= 0;
}

/** @param {unknown} value */
function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
