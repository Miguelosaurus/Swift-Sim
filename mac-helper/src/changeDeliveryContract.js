export const DELIVERY_SCHEMA_VERSION = 2;

export const DELIVERY_OUTCOMES = Object.freeze([
  "hot-reloaded",
  "queued",
  "install-link-ready",
  "install-link-pending",
  "installed",
  "install-queued",
  "install-prompt-requested",
  "install-unconfirmed",
  "no-change",
  "needs-user-action",
  "failed",
]);

const FORBIDDEN_KEYS = new Set([
  "archivePath",
  "deviceID",
  "deviceName",
  "deviceUDID",
  "ipaPath",
  "projectPath",
  "sourcePath",
  "teamID",
  "tailnetName",
  "localPort",
  "port",
  "host",
  "rawLog",
]);

export function deliveryEnvelope({
  outcome,
  message,
  reasonCode = "",
  fallbackReasonCode = "",
  rebuildReason = undefined,
  delivery = undefined,
  timing = undefined,
  error = undefined,
  warning = undefined,
  notification = undefined,
  diagnostics = undefined,
} = {}) {
  const envelope = {
    schemaVersion: DELIVERY_SCHEMA_VERSION,
    outcome: String(outcome || ""),
    message: String(message || ""),
  };
  if (reasonCode) envelope.reasonCode = String(reasonCode);
  if (fallbackReasonCode) envelope.fallbackReasonCode = String(fallbackReasonCode);
  if (rebuildReason !== undefined) envelope.rebuildReason = rebuildReason;
  if (delivery !== undefined) envelope.delivery = delivery;
  if (timing !== undefined) envelope.timing = timing;
  if (error !== undefined) envelope.error = error;
  if (warning !== undefined) envelope.warning = warning;
  if (notification !== undefined) envelope.notification = notification;
  if (diagnostics !== undefined) envelope.diagnostics = diagnostics;
  return envelope;
}

export function validateDeliveryEnvelope(value) {
  const errors = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { valid: false, errors: ["Envelope must be an object."] };
  }
  if (containsExplicitUndefined(value)) errors.push("Explicit undefined fields are not allowed.");
  if (value.schemaVersion !== DELIVERY_SCHEMA_VERSION) errors.push("Unsupported schemaVersion.");
  if (!DELIVERY_OUTCOMES.includes(value.outcome)) errors.push("Unsupported outcome.");
  if (typeof value.message !== "string" || value.message.length === 0) errors.push("message is required.");
  if (value.reasonCode !== undefined && typeof value.reasonCode !== "string") errors.push("reasonCode must be a string.");
  if (value.fallbackReasonCode !== undefined && typeof value.fallbackReasonCode !== "string") errors.push("fallbackReasonCode must be a string.");
  if (value.rebuildReason !== undefined && (typeof value.rebuildReason !== "string" || !value.rebuildReason.length || value.rebuildReason.length > 600)) errors.push("rebuildReason must be bounded explanation text.");
  collectForbiddenKeys(value, errors);

  if (value.outcome === "hot-reloaded") {
    if (value.delivery?.kind !== "live") errors.push("hot-reloaded requires live delivery.");
    if (!Number.isInteger(value.delivery?.revision) || value.delivery.revision <= 0) {
      errors.push("hot-reloaded requires a positive revision.");
    }
  }
  if (value.outcome === "install-link-ready") {
    if (value.delivery?.kind !== "install") errors.push("install-link-ready requires install delivery.");
    if (!isUserFacingLink(value.delivery?.universalLink)) errors.push("install delivery requires a universal link.");
    if (typeof value.delivery?.state !== "string") errors.push("install delivery requires state.");
    if (typeof value.delivery?.preserveData !== "boolean") errors.push("install delivery requires preserveData.");
    if (value.delivery?.customScheme !== undefined && !isUserFacingLink(value.delivery.customScheme)) {
      errors.push("install custom scheme must be a user-facing link.");
    }
    if (value.delivery?.expiresAt !== undefined && typeof value.delivery.expiresAt !== "string") {
      errors.push("install delivery expiresAt must be a string.");
    }
  }
  if (value.outcome === "install-link-pending" &&
    (value.delivery?.kind !== "install-pending" ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.delivery?.buildId || ""))) {
    errors.push("install-link-pending requires a saved build identity.");
  }
  if (["installed", "install-queued", "install-prompt-requested", "install-unconfirmed"].includes(value.outcome)) {
    const allowed = { installed: ["installed", "installed-version-observed", "already-matching-version"],
      "install-queued": ["waiting"], "install-prompt-requested": ["prompt-requested"],
      "install-unconfirmed": ["opening", "unconfirmed"] };
    if (value.delivery?.kind !== "device-install" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.delivery?.requestId || "")
      || !allowed[value.outcome].includes(value.delivery?.state) || typeof value.delivery?.requiresIOSConfirmation !== "boolean") errors.push("Invalid device install delivery.");
  }
  if (value.outcome === "queued") {
    if (value.delivery?.kind !== "pending") errors.push("queued requires pending delivery.");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/.test(value.delivery?.requestId || "")) errors.push("queued requires an opaque request identity.");
    if (!["queued", "waiting-for-device", "waiting-for-foreground", "compiling", "applying", "applied"].includes(value.delivery?.state)) errors.push("queued requires an incomplete delivery state.");
    if (typeof value.delivery?.expiresAt !== "string" || !Number.isFinite(Date.parse(value.delivery.expiresAt))) errors.push("queued requires an expiry.");
    if (value.delivery?.prepared !== undefined && typeof value.delivery.prepared !== "boolean") errors.push("queued prepared must be a boolean.");
    if (value.delivery?.normalWaiting !== undefined && typeof value.delivery.normalWaiting !== "boolean") errors.push("queued normalWaiting must be a boolean.");
    if (value.delivery?.guidanceCode !== undefined && !["OPEN_TARGET_APP", "ENABLE_PHONE_TAILSCALE", "PREPARING_UPDATE", "WAIT_FOR_APPLICATION", "WAIT_FOR_REFRESH", "CHECK_MAC", "CHECK_MATCHING_BUILD"].includes(value.delivery.guidanceCode)) errors.push("queued guidanceCode is invalid.");
    if (value.delivery?.readiness !== undefined) {
      const readiness = value.delivery.readiness;
      const codes = ["LIVE_READY", "LIVE_PHONE_TAILSCALE_OFFLINE", "LIVE_PREPARING", "LIVE_READINESS_CHECKING", "LIVE_WORKER_UNAVAILABLE", "LIVE_ENGINE_OBSERVATION_STALE", "LIVE_ENGINE_UNAVAILABLE", "LIVE_ENGINE_UPDATE_REQUIRED", "LIVE_CLIENT_UPDATE_REQUIRED", "LIVE_CAPTURE_MISMATCH", "LIVE_CAPTURE_UNAVAILABLE", "LIVE_TARGET_APP_MISMATCH", "LIVE_COMPILER_CONTEXT_UNAVAILABLE", "LIVE_SIGNING_UNAVAILABLE", "LIVE_READINESS_UNAVAILABLE"];
      if (!readiness || typeof readiness !== "object" || Array.isArray(readiness) || !codes.includes(readiness.code)
        || Object.keys(readiness).some((key) => !["code", "heartbeatAgeMs", "observationAgeMs", "lastEngineReachableAgeMs"].includes(key))
        || ["heartbeatAgeMs", "observationAgeMs", "lastEngineReachableAgeMs"].some((key) => readiness[key] !== undefined && (!Number.isSafeInteger(readiness[key]) || readiness[key] < 0))) errors.push("queued readiness is invalid.");
    }
    if (value.delivery?.requiredAppState !== undefined && value.delivery.requiredAppState !== "foreground-ready") errors.push("queued requiredAppState is invalid.");
  }
  if (["no-change", "needs-user-action", "failed"].includes(value.outcome) && value.delivery !== undefined) {
    errors.push(`${value.outcome} must not include delivery.`);
  }
  if (value.outcome === "needs-user-action" && typeof value.error?.code !== "string") {
    errors.push("needs-user-action requires a typed error code.");
  }
  if (value.error !== undefined && !isMessage(value.error)) errors.push("error requires a typed code and message.");
  if (value.notification !== undefined && (!isMessage(value.notification) || value.notification.code !== "NOTIFICATION_UNAVAILABLE" || value.notification.nextAction !== "check-mac")) errors.push("Invalid notification notice.");
  if (value.warning !== undefined && (
    !isMessage(value.warning)
  )) {
    errors.push("warning requires a typed code and message.");
  }
  if (value.previousFailure !== undefined && (!isMessage(value.previousFailure) || typeof value.previousFailure.requestId !== "string")) {
    errors.push("previousFailure requires a request, typed code and message.");
  }
  if (value.timing !== undefined && (
    !value.timing || typeof value.timing !== "object" || Array.isArray(value.timing)
    || !isNonNegativeNumber(value.timing.totalMs)
    || (value.timing.classificationMs !== undefined && !isNonNegativeNumber(value.timing.classificationMs))
  )) errors.push("timing requires finite non-negative millisecond values.");
  if (value.diagnostics !== undefined && (
    !value.diagnostics || typeof value.diagnostics !== "object" || Array.isArray(value.diagnostics)
  )) errors.push("diagnostics must be an object.");
  return { valid: errors.length === 0, errors };
}

function collectForbiddenKeys(value, errors, path = "envelope") {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) errors.push(`${path}.${key} is not allowed.`);
    collectForbiddenKeys(child, errors, `${path}.${key}`);
  }
}

function isUserFacingLink(value) {
  return typeof value === "string"
    && (/^https:\/\//.test(value) || /^swift-sim:\/\//.test(value))
    && !/[\r\n]/.test(value);
}

function isMessage(value) {
  return Boolean(value)
    && typeof value === "object"
    && !Array.isArray(value)
    && typeof value.code === "string"
    && typeof value.message === "string";
}

function isNonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function containsExplicitUndefined(value) {
  if (!value || typeof value !== "object") return false;
  return Object.values(value).some((child) => child === undefined || containsExplicitUndefined(child));
}
