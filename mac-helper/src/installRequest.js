import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { NodeArtifactStore } from "./infrastructure/nodeArtifactStore.js";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { normalizedLiveBinaryIdentity } from "./liveBinaryIdentity.js";
import { canonicalProjectPath, projectRootForDescriptor } from "./liveSessionDescriptor.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATES = new Set(["waiting", "opening", "prompt-requested", "unconfirmed", "rejected", "cancelled", "expired"]);
const MAX_NATIVE_JOURNAL_BYTES = 1024 * 1024;

// Explicit, one-shot composition only. Normal helper, notification and hot-reload
// startup never imports this module or reads/hashes a signed build for it.
export async function requestAppInstall({ buildID, operation = "enqueue", project, workspace, scheme, device = "",
  cwd = process.cwd(), now = () => Date.now(), readBuild, control, digest = hashArtifact,
  listBuilds, readDeviceBinding = readNativeDeviceBinding, notifyInstall,
  readJournal = async () => (await import("./buildDelivery.js")).readForegroundJournal(),
  restoreEngine = async (scope, guard) => (await import("./liveReload.js")).restoreStoppedLiveEngine({ ...scope, forInstall: true }, guard),
  offline = async (id, operation) => (await import("./buildDelivery.js")).offlineInstallRequest(id, operation),
} = {}) {
  try {
    if (!UUID.test(buildID || "") || !["enqueue", "status", "cancel"].includes(operation)) throw failure("INSTALL_REQUEST_INVALID");
    const id = buildID.toLowerCase();
    const request = control || (await import("./liveReload.js")).queuedLiveEngineControl;
    if (operation !== "enqueue") {
      let response = await request({ action: "install_request", operation, build_id: id });
      if (!response) response = await offline(id, operation);
      return projectResult(response, id, operation, now() / 1000);
    }
    if (!readBuild) {
      const { createPhase4ProductionStoreFactories } = await import("./persistence/phase4ProductionStores.js");
      const store = createPhase4ProductionStoreFactories({ deviceMaintenance: false }).createDeviceBuildStore();
      readBuild = value => store.get(value);
      listBuilds ||= () => store.list();
      notifyInstall ||= value => store.requestInstallAlert(value);
    }
    const build = await readBuild(id);
    if (!build || build.id !== id || build.state !== "ready" || build.signing?.deviceInstallable !== true
      || build.preserveData === false || !build.app?.teamID || !build.app?.bundleIdentifier
      || !build.app?.version || !build.app?.build || !build.artifacts?.ipaPath
      || build.tokenExpiredAt || build.ipaTransfer?.state === "superseded"
      || !Number.isFinite(Date.parse(build.expiresAt)) || Date.parse(build.expiresAt) <= now()) throw failure("INSTALL_BUILD_UNAVAILABLE");
    const selected = workspace || project;
    const buildPath = canonicalProjectPath(build.workspace || build.project);
    const rel = relative(projectRootForDescriptor(buildPath), resolve(cwd));
    if ((project && workspace) || (selected ? canonicalProjectPath(selected) !== buildPath
      : isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) || (scheme && scheme !== build.scheme)) throw failure("INSTALL_SCOPE_REQUIRED");
    let history;
    let deviceBinding;
    const readHistory = async () => history ??= await listBuilds?.() || [];
    const readDeviceContext = async () => {
      deviceBinding ??= await readDeviceBinding(build.app.teamID, build.app.bundleIdentifier);
      return { device: normalizedDeviceID(device), boundDevice: normalizedDeviceID(deviceBinding?.boundDevice),
        entryDevices: deviceBinding?.entryDevices instanceof Map ? deviceBinding.entryDevices : new Map() };
    };
    let engine = await request({ action: "status" });
    if (engine === null) {
      const priorIdentity = recoverableIdentity(build, await readHistory(), now(), await readDeviceContext());
      try {
        const restored = await restoreEngine({ project: buildPath, scheme: build.scheme,
          ...(build.buildSettings?.length ? { buildSettings: build.buildSettings } : {}) }, async () => {
          const current = await readBuild(id);
          if (JSON.stringify(binding(current)) !== JSON.stringify(binding(build)) || Date.parse(current.expiresAt) <= now())
            throw failure("INSTALL_BUILD_CHANGED");
          history = await listBuilds?.() || [];
          deviceBinding = undefined;
          const freshIdentity = recoverableIdentity(build, history, now(), await readDeviceContext());
          if (JSON.stringify(freshIdentity) !== JSON.stringify(priorIdentity)) throw failure("INSTALL_RUNNING_APP_REQUIRED");
        });
        if (restored) engine = await request({ action: "status" });
      } catch (error) {
        if (!["RECOVERY_BUILD_CONTEXT_REQUIRED", "RECOVERY_COMPONENT_REQUIRED", "RECOVERY_NETWORK_REQUIRED",
          "RECOVERY_ENGINE_UNCONFIRMED"].includes(error?.code)) throw error;
        const guidance = RECOVERY_GUIDANCE[error.code];
        return { outcome: "needs-user-action", code: "INSTALL_ENGINE_UNAVAILABLE", installed: false,
          nextAction: "check-mac", guidance };
      }
    }
    if (engine?.success !== true || !engine.data || typeof engine.data !== "object" || Array.isArray(engine.data))
      throw failure("INSTALL_ENGINE_UNAVAILABLE");
    if (engine.data.foreground_install_requests !== true) throw failure("INSTALL_ENGINE_UPDATE_REQUIRED");
    // A repeated command reads the original receipt; it cannot renew or resend it.
    const previous = await request({ action: "install_request", operation: "status", build_id: id });
    if (previous?.success === true) return projectResult(previous, id, "status", now() / 1000);
    if (previous?.error !== "INSTALL_REQUEST_NOT_FOUND") throw failure("INSTALL_QUEUE_UNAVAILABLE");
    const observed = engine.data.client_identity;
    const selector = observed?.bundle_id === build.app.bundleIdentifier
      ? normalizedLiveBinaryIdentity(observed)
      : previouslyLaunchedIdentity(build, await readHistory(), now(), await readDeviceContext());
    if (selector.bundle_id !== build.app.bundleIdentifier) throw failure("INSTALL_RUNNING_APP_REQUIRED");
    if (selector.build_number === build.app.build) throw failure(
      observed?.bundle_id === build.app.bundleIdentifier ? "INSTALL_ALREADY_RUNNING" : "INSTALL_RUNNING_APP_REQUIRED");
    if (observed?.bundle_id === selector.bundle_id && !engine.data.client_capabilities?.includes("foreground-install-v1")) throw failure("INSTALL_SDK_UPDATE_REQUIRED");
    const base = new URL(build.remoteBaseUrl);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash
      || (base.port && base.port !== "443") || !["", "/"].includes(base.pathname)
      || !/^[A-Za-z0-9_-]{24,256}$/.test(build.token)) throw failure("INSTALL_BUILD_UNAVAILABLE");
    const manifest = new URL(`/api/device-builds/${id}/artifact/manifest`, base);
    manifest.searchParams.set("token", build.token);
    const sha256 = await digest(build.artifacts.ipaPath);
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw failure("INSTALL_BUILD_UNAVAILABLE");
    // Revalidate the authoritative record after hashing; do not freeze a revoked
    // or replaced payload, or let an expired delivery become a new permission.
    const current = await readBuild(id);
    if (JSON.stringify(binding(current)) !== JSON.stringify(binding(build)) || Date.parse(current.expiresAt) <= now()) throw failure("INSTALL_BUILD_CHANGED");
    const value = JSON.stringify({ buildID: id, bundleID: build.app.bundleIdentifier, version: build.app.version,
      build: build.app.build, sha256, manifestURL: manifest.href,
      expiresAt: Math.min(Date.parse(build.expiresAt), now() + 2 * 60 * 60 * 1000) / 1000 });
    let enqueued = await request({ action: "install_request", operation: "enqueue", build_id: id, selector, value });
    if (enqueued?.success !== true && enqueued?.error === "INSTALL_REQUEST_CONFLICT") {
      const resolved = await resolveInstallConflict({ id, build, selector, now, readBuild, readJournal, readDeviceContext, request });
      if (resolved.cleared) {
        const fresh = await readBuild(id);
        if (JSON.stringify(binding(fresh)) !== JSON.stringify(binding(build)) || Date.parse(fresh.expiresAt) <= now()) throw failure("INSTALL_BUILD_CHANGED");
        enqueued = await request({ action: "install_request", operation: "enqueue", build_id: id, selector, value });
      }
      if (enqueued?.success !== true && enqueued?.error === "INSTALL_REQUEST_CONFLICT") {
        throw conflictFailure(resolved.conflict);
      }
    }
    const projected = projectResult(enqueued, id, "enqueue", now() / 1000);
    if (projected.state === "waiting") {
      try { await notifyInstall?.(id); } catch { /* Preserve the queued install receipt if activity storage is unavailable. */ }
    }
    return projected;
  } catch (error) {
    const code = error?.code === "RECOVERY_ENGINE_ACTIVE" ? "INSTALL_ENGINE_RECONCILE_REQUIRED"
      : ["SWIFT_SIM_LIVE_ENGINE_BUSY", "SWIFT_SIM_LOCK_BUSY"].includes(error?.code) ? "INSTALL_QUEUE_BUSY"
      : Object.hasOwn(GUIDANCE, error?.code) ? error.code : "INSTALL_REQUEST_UNAVAILABLE";
    return { outcome: "needs-user-action", code, guidance: error?.guidance || GUIDANCE[code], installed: false,
      ...(error?.conflictingBuildID ? { conflictingBuildID: error.conflictingBuildID } : {}),
      ...(error?.conflictingState ? { conflictingState: error.conflictingState } : {}),
      ...(error?.resolvesAt ? { resolvesAt: error.resolvesAt } : {}),
      nextAction: error?.nextAction || (code === "INSTALL_REQUEST_NOT_FOUND" ? "none" : code === "INSTALL_QUEUE_BUSY" ? "wait"
        : code === "INSTALL_REQUEST_CONFLICT" ? "check-status"
        : ["INSTALL_DEBUG_BASELINE_REQUIRED", "INSTALL_RUNNING_APP_REQUIRED", "INSTALL_SDK_UPDATE_REQUIRED"].includes(code)
          ? "open-swift-sim" : "check-mac") };
  }
}

function binding(build) {
  if (!build) return null;
  return { id: build.id, app: build.app, signing: build.signing, state: build.state, token: build.token,
    expired: build.tokenExpiredAt, expiresAt: build.expiresAt, transfer: build.ipaTransfer?.state, base: build.remoteBaseUrl,
    ipa: build.artifacts?.ipaPath, project: build.project, workspace: build.workspace, scheme: build.scheme, preserveData: build.preserveData };
}
function projectResult(response, id, operation = "", timestamp = Date.now() / 1000) {
  let value = response?.data;
  if (response?.success !== true || value?.build_id !== id || !STATES.has(value.state)
    || value.installed !== false || value.requires_ios_confirmation !== true || !Number.isFinite(value.expires_at)) {
    throw failure(Object.hasOwn(GUIDANCE, response?.error) ? response.error : "INSTALL_REQUEST_UNAVAILABLE");
  }
  if (value.state === "waiting" && value.expires_at <= timestamp) value = { ...value, state: "expired" };
  const handed = ["opening", "prompt-requested", "unconfirmed"].includes(value.state);
  return { outcome: "install-request", buildID: id, state: value.state,
    ...(operation === "cancel" && handed ? { code: "INSTALL_HANDOFF_PENDING" } : {}),
    nextAction: operation === "cancel" && handed ? "check-status" : value.state === "waiting" ? "open-app" : ["opening", "unconfirmed"].includes(value.state) ? "check-status"
      : value.state === "prompt-requested" ? "confirm-install" : "none",
    expiresAt: new Date(value.expires_at * 1000).toISOString(), installed: false, requiresIOSConfirmation: true,
    guidance: operation === "cancel" && handed ? "Check build delivery status. Download evidence determines whether another installation must wait."
      : value.state === "waiting" ? "Queued. Unlock your iPhone and return to the matching Debug app to see the iOS install prompt. Confirm Install when prompted."
      : value.state === "prompt-requested" ? "The app handed the request to iOS. Confirm Install, and Download if iOS asks about cellular data. Installation is not yet verified."
      : value.state === "unconfirmed" || value.state === "opening" ? "The handoff may have occurred. Check the phone; this request will not be sent again automatically."
      : `The install request is ${value.state}. No installation success is inferred.` };
}
async function hashArtifact(path) {
  const artifacts = new NodeArtifactStore();
  try {
    const approved = artifacts.resolveContained(dirname(path), path);
    return await artifacts.sha256(approved);
  } catch (error) {
    throw failure(error?.code === "ARTIFACT_CHANGED" ? "INSTALL_BUILD_CHANGED" : "INSTALL_BUILD_UNAVAILABLE");
  }
}
// Reuse existing helper-owned launch receipts only when the app is disconnected.
// This is a future exact-match selector, never a claim that a phone is reachable
// or still running that build. A new compiler capture is not install evidence.
function recoverableIdentity(target, builds, timestamp, deviceContext) {
  try { return previouslyLaunchedIdentity(target, builds, timestamp, deviceContext); }
  catch (error) {
    if (error?.code !== "INSTALL_RUNNING_APP_REQUIRED") throw error;
    return null;
  }
}
function previouslyLaunchedIdentity(target, builds, timestamp, deviceContext = {}) {
  const targetDevice = targetDeviceID(target, deviceContext);
  const candidates = [];
  for (const build of builds || []) {
    try {
      const receipt = build.installation;
      const seen = Date.parse(receipt?.lastSeenAt || "");
      if (!["launch-confirmed", "verified"].includes(receipt?.state)
        || build.state !== "ready" || build.signing?.deviceInstallable !== true
        || build.app?.teamID !== target.app.teamID
        || build.app?.bundleIdentifier !== target.app.bundleIdentifier
        || !deviceMatches(build, targetDevice, deviceContext.entryDevices)) continue;
      const configuration = String(build.configuration).toLowerCase();
      if (configuration === "release" || (configuration === "debug" && build.liveReload?.eligible !== true)) {
        const installedAt = Date.parse(receipt.lastSeenAt || receipt.verifiedAt || "");
        if (Number.isFinite(installedAt) && installedAt <= timestamp + 5000)
          candidates.push({ identity: null, seen: installedAt });
        continue;
      }
      if (!/^[a-f0-9]{64}$/.test(receipt.launchFingerprint || "")
        || receipt.launchFingerprint !== receipt.launchProcessFingerprint
        || !Number.isFinite(seen) || seen > timestamp + 5000
        || configuration !== "debug"
        || build.liveReload?.eligible !== true || build.liveReload?.compilerReady !== true
        || !Number.isFinite(build.liveReload?.recovery?.completedAt)
        || build.liveReload.recovery.completedAt > seen
        || !Number.isFinite(Date.parse(build.createdAt)) || Date.parse(build.createdAt) > seen) continue;
      const identity = normalizedLiveBinaryIdentity(build.liveReload.recovery.provenance?.binaryIdentity);
      if (identity.bundle_id !== build.app.bundleIdentifier || identity.bundle_version !== build.app.version
        || identity.build_number !== build.app.build) continue;
      candidates.push({ identity, seen });
    } catch { /* An incomplete historical record grants no install selector. */ }
  }
  candidates.sort((a, b) => b.seen - a.seen);
  if (!candidates.length || candidates[0].seen === candidates[1]?.seen) throw failure("INSTALL_RUNNING_APP_REQUIRED");
  if (!candidates[0].identity) throw failure("INSTALL_DEBUG_BASELINE_REQUIRED");
  return candidates[0].identity;
}
function normalizedDeviceID(value) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 255 ? value.trim() : "";
}
function targetDeviceID(target, deviceContext = {}) {
  const explicit = normalizedDeviceID(deviceContext.device);
  const transfer = normalizedDeviceID(target.ipaTransfer?.completedDeviceUDID);
  if (explicit && transfer && explicit !== transfer) throw failure("INSTALL_RUNNING_APP_REQUIRED");
  return explicit || transfer || normalizedDeviceID(deviceContext.boundDevice);
}
function deviceMatches(build, targetDevice, entryDevices) {
  const recorded = new Set([
    normalizedDeviceID(build.ipaTransfer?.completedDeviceUDID),
    normalizedDeviceID(entryDevices?.get(build.id)),
  ].filter(Boolean));
  if (recorded.size > 1) return false;
  if (!targetDevice || recorded.size === 0) return true;
  return recorded.has(targetDevice);
}
export function readNativeDeviceBinding(teamID, bundleIdentifier, root = join(homedir(), ".swift-sim", "native-build-delivery")) {
  const key = createHash("sha256").update(`${teamID}:${bundleIdentifier}`).digest("hex");
  const file = join(root, `${key}.json`);
  try {
    const dir = lstatSync(root);
    if (!dir.isDirectory() || dir.isSymbolicLink() || dir.mode & 0o077 || (process.getuid && dir.uid !== process.getuid()))
      throw failure("INSTALL_QUEUE_UNAVAILABLE");
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.mode & 0o077
      || (process.getuid && stat.uid !== process.getuid()) || stat.size > MAX_NATIVE_JOURNAL_BYTES)
      throw failure("INSTALL_QUEUE_UNAVAILABLE");
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.schema !== 1
      || (parsed.boundDevice !== undefined && (typeof parsed.boundDevice !== "string" || parsed.boundDevice.length > 255))
      || (parsed.entries !== undefined && (!parsed.entries || typeof parsed.entries !== "object" || Array.isArray(parsed.entries))))
      throw failure("INSTALL_QUEUE_UNAVAILABLE");
    const entryDevices = new Map();
    for (const [id, entry] of Object.entries(parsed.entries || {})) {
      const udid = normalizedDeviceID(entry?.deviceUDID);
      if (udid) entryDevices.set(id, udid);
    }
    return { boundDevice: normalizedDeviceID(parsed.boundDevice), entryDevices };
  } catch (error) {
    if (error?.code === "ENOENT") return { boundDevice: "", entryDevices: new Map() };
    throw error?.code === "INSTALL_QUEUE_UNAVAILABLE" ? error : failure("INSTALL_QUEUE_UNAVAILABLE");
  }
}
function failure(code) { return Object.assign(new Error(code), { code }); }
async function resolveInstallConflict({ id, build, selector, now, readBuild, readJournal, readDeviceContext, request }) {
  let entries = [];
  try { entries = (await readJournal()) || []; } catch { return { cleared: false, conflict: null }; }
  const timestamp = now() / 1000;
  const blocking = entries.filter(entry => entry && entry.id !== id && entry.selector?.bundle_id === build.app.bundleIdentifier
    && ((entry.state === "waiting" && entry.expiresAt > timestamp) || ["opening", "prompt-requested", "unconfirmed"].includes(entry.state)));
  if (!blocking.length) return { cleared: false, conflict: null };
  let deviceContext = {};
  try { deviceContext = await readDeviceContext(); } catch { deviceContext = {}; }
  const unresolved = [];
  const stale = [];
  for (const entry of blocking) {
    const record = entry.state === "waiting" ? await readBuild(entry.id) : null;
    if (entry.state === "waiting" && isResolvedWaitingConflict(record, build, selector, now(), deviceContext)) stale.push(entry);
    else unresolved.push(entry);
  }
  if (unresolved.length || !stale.length) return { cleared: false, conflict: unresolved[0] || blocking[0] };
  for (const entry of stale) {
    const cancelled = await request({ action: "install_request", operation: "cancel", build_id: entry.id });
    if (!(cancelled?.error === "INSTALL_REQUEST_NOT_FOUND" || (cancelled?.success === true && ["cancelled", "expired"].includes(cancelled.data?.state))))
      return { cleared: false, conflict: entry };
  }
  return { cleared: true, conflict: null };
}
function isResolvedWaitingConflict(record, targetBuild, selector, timestampMs, deviceContext = {}) {
  if (!record) return false;
  if (["launch-confirmed", "verified"].includes(record.installation?.state)) return true;
  if (record.ipaTransfer?.state === "superseded" || Boolean(record.tokenExpiredAt)) return true;
  if (Number.isFinite(Date.parse(record.expiresAt)) && Date.parse(record.expiresAt) <= timestampMs) return true;
  if (record.app?.bundleIdentifier === selector.bundle_id
    && record.app?.version === selector.bundle_version && record.app?.build === selector.build_number) return true;
  const olderCreatedAt = Date.parse(record.createdAt || "");
  const targetCreatedAt = Date.parse(targetBuild.createdAt || "");
  if (Number.isFinite(olderCreatedAt) && Number.isFinite(targetCreatedAt) && olderCreatedAt < targetCreatedAt
    && record.app?.bundleIdentifier === targetBuild.app.bundleIdentifier
    && record.app?.teamID === targetBuild.app.teamID) {
    try {
      const targetDevice = targetDeviceID(targetBuild, deviceContext);
      if (deviceMatches(record, targetDevice, deviceContext.entryDevices)) return true;
    } catch { return false; }
  }
  return false;
}
function conflictFailure(conflict) {
  const error = failure("INSTALL_REQUEST_CONFLICT");
  if (!conflict) return error;
  const resolvesAt = Number.isFinite(conflict.expiresAt) ? new Date(conflict.expiresAt * 1000).toISOString() : "";
  error.conflictingBuildID = conflict.id;
  error.conflictingState = conflict.state;
  if (resolvesAt) error.resolvesAt = resolvesAt;
  error.nextAction = "check-status";
  error.guidance = conflict.state === "waiting"
    ? `Build ${conflict.id} is still waiting for this app${resolvesAt ? ` (expires ${resolvesAt})` : ""}. Cancel it with: swift-sim request-install --build-id ${conflict.id} --cancel`
    : `Build ${conflict.id} is ${conflict.state} for this app${resolvesAt ? ` (expires ${resolvesAt})` : ""}. Inspect it with: swift-sim request-install --build-id ${conflict.id} --status`;
  return error;
}
const RECOVERY_GUIDANCE = {
  RECOVERY_BUILD_CONTEXT_REQUIRED: "Swift Sim could not verify the saved live session for this project. Run swift-sim live-start --project <project> --scheme <scheme> on the Mac, or use the saved build’s install link.",
  RECOVERY_COMPONENT_REQUIRED: "Swift Sim could not verify the installed live engine. Repair Swift Sim on the Mac or use the saved build’s install link.",
  RECOVERY_NETWORK_REQUIRED: "The saved private connection for Swift Sim is unavailable. Connect the Mac to its Tailnet or use the saved build’s install link.",
  RECOVERY_ENGINE_UNCONFIRMED: "Swift Sim tried to restart the Mac live engine and could not confirm it started. Check Swift Sim on the Mac or use the saved build’s install link.",
};
const GUIDANCE = {
  INSTALL_REQUEST_INVALID: "Select one saved build and one operation: request, status, or cancel.",
  INSTALL_BUILD_UNAVAILABLE: "A ready, signed, unexpired saved build is required. No build or link renewal was started.",
  INSTALL_BUILD_CHANGED: "The saved build changed while preparing the request. Nothing was queued.",
  INSTALL_SCOPE_REQUIRED: "Run from the matching app project or provide its --project/--workspace and --scheme.",
  INSTALL_DEBUG_BASELINE_REQUIRED: "The latest verified install is a Release build or a Debug build without SwiftSimLive enabled, so it cannot show an in-app install prompt. Use swift-sim deliver-build --build-id <id> or the saved build’s install link (or install a SwiftSimLive-enabled Debug build first).",
  INSTALL_RUNNING_APP_REQUIRED: "Swift Sim could not identify an installed Debug app that can show the prompt. Use the saved build’s install link or open the matching Debug app to retry.",
  INSTALL_ALREADY_RUNNING: "The matching connected app already reports this build. No prompt was requested.",
  INSTALL_ENGINE_UNAVAILABLE: "The Mac live engine is not responding. Check Swift Sim on the Mac or use the saved build's install link. No new install request was queued.",
  INSTALL_ENGINE_UPDATE_REQUIRED: "Update the Swift Sim engine before requesting installs through the Debug connection.",
  INSTALL_SDK_UPDATE_REQUIRED: "This Debug app needs the one-time SDK update for foreground installation requests.",
  INSTALL_REQUEST_CONFLICT: "Another request for this app is pending or uncertain. Inspect or cancel it before requesting another build.",
  INSTALL_REQUEST_NOT_FOUND: "No install request is saved for that build.",
  INSTALL_QUEUE_CAPACITY: "The bounded install request history is full. Existing requests were preserved.",
  INSTALL_ENGINE_RECONCILE_REQUIRED: "The running engine owns this journal but could not confirm the request. Recover the existing delivery on the Mac before cancelling again; its records were preserved.",
  INSTALL_QUEUE_BUSY: "Another engine lifecycle operation is active. Wait for it to finish, then check the existing request.",
  INSTALL_QUEUE_UNAVAILABLE: "The private install queue is unavailable. No request will be replayed automatically.",
  INSTALL_REQUEST_UNAVAILABLE: "The request could not be confirmed. Read its status before trying again; no installation success is inferred.",
};
