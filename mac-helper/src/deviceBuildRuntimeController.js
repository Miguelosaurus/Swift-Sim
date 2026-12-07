// @ts-check

import { normalizeDeviceBuildTTLMinutes } from "./deviceBuildDefaults.js";
import { runDeliveryCleanupSafely } from "./deliveryCleanupScheduler.js";
import { trackDeviceBuildTask as trackRegisteredDeviceBuildTask } from "./deviceBuildTaskTracker.js";
import { recordDeviceBuildFailure } from "./buildFailure.js";
import {
  MANAGED_DELIVERY_PROVIDER,
  MANAGED_DELIVERY_RETRY,
  MANAGED_DELIVERY_UNAVAILABLE,
} from "./managedDeliveryProtocol.js";
export const NOTIFICATION_UNAVAILABLE = Object.freeze({
  code: "NOTIFICATION_UNAVAILABLE",
  message:
    "The build is ready, but its Companion announcement could not be confirmed. Check the Mac; installation status is unchanged.",
  nextAction: "check-mac",
});

const ANNOUNCEMENT_FAILURE_CODES = new Set([
  "ANNOUNCE_HELPER_UNAVAILABLE",
  "ANNOUNCE_HELPER_START_FAILED",
  "ANNOUNCE_BUILD_ACTIVE",
  "ANNOUNCE_PAIRING_UNAVAILABLE",
  "ANNOUNCE_PAIRING_CHANGED",
  "ANNOUNCE_ACTIVITY_TIMEOUT",
  "ANNOUNCE_ACTIVITY_UNAUTHORIZED",
  "ANNOUNCE_ACTIVITY_UNAVAILABLE",
  "ANNOUNCE_EVENT_MISSING",
]);

/** @typedef {import("./infrastructure/ports.js").Clock} Clock */
/** @typedef {{ mode?: string, provider?: string | undefined, expiresAt?: string | undefined, generation?: string, referenceID?: string }} BuildDelivery */
/** @typedef {{ cancelPath?: string }} BuildControl */
/** @typedef {{ id?: string }} PendingRenewal */
/** @typedef {{
 *   id: string,
 *   state: string,
 *   project?: unknown,
 *   workspace?: unknown,
 *   scheme?: string,
 *   configuration?: unknown,
 *   remoteBaseUrl?: unknown,
 *   delivery?: BuildDelivery,
 *   exportMethod?: unknown,
 *   installTTLMinutes?: unknown,
 *   ttlMinutes?: unknown,
 *   preserveData?: boolean,
 *   installAlertRequested?: boolean,
 *   buildSettings?: unknown[],
 *   allowProvisioningUpdates?: boolean,
 *   control?: BuildControl,
 *   pendingRenewal?: PendingRenewal,
 *   expiresAt?: string,
 *   logs?: string[],
 *   app?: unknown,
 *   artifacts?: { ipaPath?: string },
 *   notification?: typeof NOTIFICATION_UNAVAILABLE,
 * }} BuildRecord */
/** @typedef {{ afterTerminalBuild(build: BuildRecord): unknown }} ArtifactRetentionLike */
/** @typedef {{ id: string, generation: string, referenceID: string, nextAttemptAt?: string, createdAt?: string }} DeliveryCleanupJob */
/** @typedef {{ generation?: string, provider?: string, status?: string, publicBaseUrl?: string, expiresAt?: string, references?: string[] }} DeliveryStatus */
/** @typedef {{ generation?: string, provider?: string, publicBaseUrl: string, expiresAt?: string }} DeliveryResult */
/** @typedef {{
 *   create(input: Record<string, unknown>): BuildRecord,
 *   save(build: BuildRecord): unknown,
 *   list(): BuildRecord[],
 *   get?(id: string): BuildRecord | undefined | null,
 *   nextBuildNumber(app: unknown, current: unknown): string,
 *   buildStorageHistory?(): unknown[],
 *   listDeliveryReferenceCleanupJobs(): DeliveryCleanupJob[],
 *   completeDeliveryReferenceCleanupJob(jobID: string): unknown,
 *   failDeliveryReferenceCleanupJob(jobID: string, error: unknown): unknown,
 * }} DeviceBuildStoreLike */
/** @typedef {{
 *   ensure(input: { ttlMinutes: number, cancelPath: string, referenceID: string, managed?: boolean, keepUntil?: string, background?: boolean }): Promise<DeliveryResult>,
 *   managedDeliveryEnabled?(): boolean,
 *   managedRecoveryAllowed?(): boolean,
 *   canServeManagedLink?(baseURL: string): boolean | Promise<boolean>,
 *   stopGeneration(generation: string, options: { referenceID: string }): boolean,
 *   statuses(): DeliveryStatus[],
 * }} DeviceDeliveryLike */
/** @typedef {{
 *   once(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown,
 *   off(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown,
 * }} SignalRuntime */
/** @typedef {{
 *   store: DeviceBuildStoreLike,
 *   delivery: DeviceDeliveryLike,
 *   pathExists(path: string): boolean,
 *   clock: Clock,
 *   capabilityExpiresAt(input: { ttlMinutes: number, deliveryExpiresAt: string, now: number }): string,
 *   runBuild(build: BuildRecord, options: { save(next: BuildRecord): unknown, nextBuildNumber(app: unknown, current: unknown): string, previousBuilds: unknown[] }): Promise<unknown>,
 *   resumeBuild?(build: BuildRecord, options: { save(next: BuildRecord): unknown, readCurrent(): BuildRecord | undefined | null }): Promise<unknown>,
 *   requestCancellation(build: BuildRecord, reason: string): unknown,
 *   terminateRecordedWorker(build: BuildRecord): Promise<boolean>,
 *   signals: SignalRuntime,
 *   artifactRetention?: ArtifactRetentionLike,
 *   announceReadyBuild(buildID: string): Promise<unknown>,
 *   reportRetentionError?(message: string): unknown,
 *   privateDeliveryBaseUrl?(): string | Promise<string>,
 * }} DeviceBuildRuntimeDependencies */

const ACTIVE_BUILD_STATES = new Set([
  "validating",
  "preparing",
  "archiving",
  "building",
  "exporting",
  "delivering",
]);

/** @param {DeviceBuildRuntimeDependencies} dependencies */
export function createDeviceBuildRuntimeController(dependencies) {
  validateDependencies(dependencies);
  /** @type {Map<string, { build: BuildRecord, promise: Promise<unknown> }>} */
  const activeTasks = new Map();
  /** @type {Map<string, BuildRecord>} */
  const pendingTerminalBuilds = new Map();
  let deliveryCleanupRunning = false;
  let nextManagedDeliveryAttemptAt = 0;
  let managedDeliveryReconciling = false;

  return Object.freeze({
    createBuild,
    defaultDeliveryMode,
    prepareDelivery,
    runCliBuild,
    resumeCliBuild,
    startBuild,
    trackTask,
    recoverInterruptedBuilds,
    drainDeliveryReferences,
    scheduleDeliveryCleanup,
    flushTerminalBuildFailures,
    pendingTerminalFailures: () => [...pendingTerminalBuilds.keys()],
    projectBuildState,
    activeTasks: () => [...activeTasks.values()],
    cancelBuild,
  });

  function defaultDeliveryMode() {
    return dependencies.delivery.managedDeliveryEnabled?.() ? "managed-tunnel" : "quick-tunnel";
  }
  /** @param {BuildRecord} build @param {string} reason */
  function cancelBuild(build, reason) {
    return dependencies.requestCancellation(build, reason);
  }

  /** @param {Record<string, unknown>} values */
  async function createBuild(values) {
    const remoteBaseUrl = values["remote-base-url"] || "";
    const delivery = values.delivery || (remoteBaseUrl ? "custom" : defaultDeliveryMode());
    if (delivery !== "custom" && delivery !== "quick-tunnel" && delivery !== "managed-tunnel") {
      throw new Error("Device delivery must be custom, quick-tunnel, or managed-tunnel.");
    }
    if (delivery === "custom" && !remoteBaseUrl) {
      throw new Error("Custom device delivery requires --remote-base-url.");
    }
    if (
      delivery === "managed-tunnel" &&
      (remoteBaseUrl || !dependencies.delivery.managedDeliveryEnabled?.())
    ) {
      throw new Error(
        "Managed Cloudflare delivery requires a Swift Sim enrollment and uses its assigned URL.",
      );
    }
    const build = dependencies.store.create({
      project: values.project || "",
      workspace: values.workspace || "",
      scheme: requiredString(values.scheme, "scheme"),
      configuration: values.configuration || "Release",
      remoteBaseUrl,
      delivery,
      exportMethod: values["export-method"] || "development",
      ttlMinutes: values["ttl-minutes"],
      preserveData: !values["replace-app-data"],
    });
    if (typeof values["notify-install"] === "boolean")
      build.installAlertRequested = values["notify-install"];
    build.buildSettings = Array.isArray(values["build-setting"]) ? values["build-setting"] : [];
    build.allowProvisioningUpdates = Boolean(values["allow-provisioning-updates"]);
    dependencies.store.save(build);
    return build;
  }

  /** @param {BuildRecord} build @param {{ markBuildFailed?: boolean, background?: boolean }} [options] */
  async function prepareDelivery(build, { markBuildFailed = true, background = false } = {}) {
    let startedGeneration = "";
    let deliveryReferenceID = "";
    try {
      ensureBuildNotCancelled(build);
      const ttlMinutes = normalizeDeviceBuildTTLMinutes(build.installTTLMinutes);
      const managed = build.delivery?.mode === "managed-tunnel";
      if (!managed && (build.remoteBaseUrl || build.delivery?.mode === "custom")) {
        return markCustomDeliveryReady(build, ttlMinutes);
      }

      deliveryReferenceID = build.pendingRenewal?.id
        ? `renewal:${build.pendingRenewal.id}`
        : build.delivery?.referenceID || `build:${build.id}`;
      let delivery;
      try {
        delivery = await dependencies.delivery.ensure({
          ttlMinutes,
          cancelPath: build.control?.cancelPath || "",
          referenceID: deliveryReferenceID,
          ...(managed ? { managed, background } : {}),
        });
      } catch (error) {
        // A finished, signed build must not be lost because a public Quick
        // Tunnel was refused (for example Cloudflare's 429 / error 1015).
        // When the Mac's private Tailscale route already serves the helper,
        // a paired phone can install over it without any public tunnel.
        if (managed || build.pendingRenewal || hasErrorCode(error, "SWIFT_SIM_BUILD_CANCELLED"))
          throw error;
        const privateBaseUrl = await privateDeliveryBaseUrl();
        if (!privateBaseUrl) throw error;
        ensureBuildNotCancelled(build);
        build.remoteBaseUrl = privateBaseUrl;
        buildLogs(build).push(
          `${error instanceof Error ? error.message : String(error)} Using the Mac's private Tailscale route instead.`,
        );
        return markCustomDeliveryReady(build, ttlMinutes);
      }
      startedGeneration = delivery.generation || "";
      ensureBuildNotCancelled(build);
      build.expiresAt = dependencies.capabilityExpiresAt({
        ttlMinutes,
        deliveryExpiresAt: delivery.expiresAt || "",
        now: dependencies.clock.now().getTime(),
      });
      build.remoteBaseUrl = delivery.publicBaseUrl;
      build.delivery = {
        mode: managed ? "managed-tunnel" : "quick-tunnel",
        provider: managed ? MANAGED_DELIVERY_PROVIDER : delivery.provider,
        expiresAt: delivery.expiresAt,
        generation: delivery.generation || "",
        referenceID: deliveryReferenceID,
      };
      build.state = "ready";
      buildLogs(build).push(
        managed
          ? "Managed Cloudflare install link is ready."
          : "Temporary HTTPS install link is ready. Tailscale is not required.",
      );
      dependencies.store.save(build);
      return build;
    } catch (error) {
      if (startedGeneration && deliveryReferenceID) {
        try {
          dependencies.delivery.stopGeneration(startedGeneration, {
            referenceID: deliveryReferenceID,
          });
        } catch {}
      }
      if (hasErrorCode(error, "SWIFT_SIM_BUILD_CANCELLED")) throw error;
      if (hasErrorCode(error, MANAGED_DELIVERY_UNAVAILABLE)) {
        deferManagedDelivery(error);
        if (markBuildFailed && !build.pendingRenewal) {
          saveManagedDeliveryPending(
            build,
            error instanceof Error ? error.message : MANAGED_DELIVERY_RETRY,
          );
          return build;
        }
      }
      if (markBuildFailed) build.state = "failed";
      buildLogs(build).push(error instanceof Error ? error.message : String(error));
      try {
        dependencies.store.save(build);
      } catch {}
      throw error;
    }
  }

  /** @param {BuildRecord} build @param {number} ttlMinutes */
  function markCustomDeliveryReady(build, ttlMinutes) {
    build.expiresAt = dependencies.capabilityExpiresAt({
      ttlMinutes,
      deliveryExpiresAt: "",
      now: dependencies.clock.now().getTime(),
    });
    build.delivery = {
      mode: "custom",
      provider: "user-configured",
      expiresAt: build.expiresAt,
    };
    build.state = "ready";
    ensureBuildNotCancelled(build);
    dependencies.store.save(build);
    return build;
  }

  async function privateDeliveryBaseUrl() {
    if (typeof dependencies.privateDeliveryBaseUrl !== "function") return "";
    try {
      const value = await dependencies.privateDeliveryBaseUrl();
      return typeof value === "string" && /^https?:\/\//.test(value) ? value : "";
    } catch {
      return "";
    }
  }

  /** @param {BuildRecord} build */
  async function runCliBuild(build) {
    return runCliOperation(build, () => runBuildPipeline(build));
  }

  /** @param {string} buildID */
  async function resumeCliBuild(buildID) {
    if (!dependencies.resumeBuild)
      throw new Error("This helper cannot resume preserved Debug builds. Update Swift Sim first.");
    const build =
      dependencies.store.get?.(buildID) ||
      dependencies.store.list().find((item) => item.id === buildID);
    if (!build) throw new Error("Unknown device build id.");
    if (build.state !== "failed")
      throw new Error("Only a failed preserved Debug build can be resumed.");
    if ([...activeTasks.values()].some((task) => task.build.id === buildID))
      throw new Error("This device build already has an active task.");
    return /** @type {Promise<BuildRecord>} */ (
      trackInternal(`resume:${build.id}`, build, () =>
        runCliOperation(build, () => runBuildPipeline(build, { resume: true })),
      )
    );
  }

  /** @param {BuildRecord} build @param {() => Promise<BuildRecord>} operation */
  async function runCliOperation(build, operation) {
    const interrupt = () => {
      dependencies.requestCancellation(build, "Swift Sim device build was interrupted.");
    };
    dependencies.signals.once("SIGTERM", interrupt);
    dependencies.signals.once("SIGINT", interrupt);
    try {
      return await operation();
    } finally {
      dependencies.signals.off("SIGTERM", interrupt);
      dependencies.signals.off("SIGINT", interrupt);
    }
  }

  /** @param {BuildRecord} build */
  function startBuild(build) {
    return trackInternal(`build:${build.id}`, build, async () => {
      try {
        return await runBuildPipeline(build);
      } catch (error) {
        if (hasErrorCode(error, "SWIFT_SIM_BUILD_CANCELLED")) {
          build.state = "failed";
          buildLogs(build).push("Build was interrupted before completion.");
          try {
            dependencies.store.save(build);
          } catch {}
          await retainTerminalBuild(build);
        }
        return undefined;
      }
    });
  }

  /**
   * @param {string} key
   * @param {BuildRecord} build
   * @param {() => Promise<BuildRecord>} operation
   * @returns {Promise<BuildRecord>}
   */
  function trackTask(key, build, operation) {
    return /** @type {Promise<BuildRecord>} */ (trackInternal(key, build, operation));
  }

  async function recoverInterruptedBuilds() {
    for (const build of dependencies.store
      .list()
      .filter((candidate) => ACTIVE_BUILD_STATES.has(candidate.state))) {
      if (
        build.state === "delivering" &&
        build.delivery?.mode === "managed-tunnel" &&
        build.artifacts?.ipaPath &&
        dependencies.pathExists(build.artifacts.ipaPath)
      ) {
        saveManagedDeliveryPending(build);
        continue;
      }
      dependencies.requestCancellation(build, "Recovering an interrupted Swift Sim helper run.");
      const terminated = await dependencies.terminateRecordedWorker(build);
      for (const delivery of dependencies.delivery.statuses()) {
        for (const referenceID of delivery.references || []) {
          if (
            referenceID === `build:${build.id}` ||
            referenceID === `renewal:${build.pendingRenewal?.id || ""}`
          ) {
            try {
              dependencies.delivery.stopGeneration(delivery.generation || "", { referenceID });
            } catch {}
          }
        }
      }
      build.state = "failed";
      buildLogs(build).push(
        terminated
          ? "A previous helper run ended during this build. Start a new build to continue."
          : "A previous helper run ended during this build, and its worker could not be safely confirmed stopped.",
      );
      try {
        dependencies.store.save(build);
      } catch {}
      await retainTerminalBuild(build);
    }
  }

  async function drainDeliveryReferences() {
    if (deliveryCleanupRunning) return;
    deliveryCleanupRunning = true;
    try {
      // Reuse the existing maintenance tick. This retries only terminal
      // metadata, never the Xcode build or an install operation.
      flushTerminalBuildFailures();
      for (const job of dependencies.store.listDeliveryReferenceCleanupJobs()) {
        const dueAt = Date.parse(job.nextAttemptAt || job.createdAt || "");
        if (Number.isFinite(dueAt) && dueAt > dependencies.clock.now().getTime()) continue;
        try {
          const released = dependencies.delivery.stopGeneration(job.generation, {
            referenceID: job.referenceID,
          });
          if (!released) {
            throw new Error("Delivery generation is still referenced or could not be stopped.");
          }
          dependencies.store.completeDeliveryReferenceCleanupJob(job.id);
        } catch (error) {
          dependencies.store.failDeliveryReferenceCleanupJob(job.id, error);
        }
      }
    } finally {
      deliveryCleanupRunning = false;
    }
  }

  function scheduleDeliveryCleanup() {
    return runDeliveryCleanupSafely(async () => {
      await drainDeliveryReferences();
      await reconcileManagedDelivery();
    });
  }

  /** @param {unknown} error */
  function deferManagedDelivery(error) {
    const retryAfter = Number(/** @type {{ retryAfter?: number }} */ (error)?.retryAfter);
    nextManagedDeliveryAttemptAt =
      dependencies.clock.now().getTime() +
      (Number.isFinite(retryAfter) ? Math.max(1, retryAfter) : 30) * 1000;
  }

  /** @param {BuildRecord} build */
  function saveManagedDeliveryPending(build, message = MANAGED_DELIVERY_RETRY) {
    build.state = "ready";
    if (buildLogs(build).at(-1) !== message) buildLogs(build).push(message);
    dependencies.store.save(build);
  }

  async function reconcileManagedDelivery() {
    if (
      managedDeliveryReconciling ||
      !dependencies.delivery.managedDeliveryEnabled?.() ||
      dependencies.delivery.managedRecoveryAllowed?.() === false
    )
      return;
    const now = dependencies.clock.now().getTime();
    if (now < nextManagedDeliveryAttemptAt) return;
    const builds = dependencies.store
      .list()
      .filter(
        (build) =>
          build.state === "ready" &&
          build.delivery?.mode === "managed-tunnel" &&
          build.artifacts?.ipaPath &&
          dependencies.pathExists(build.artifacts.ipaPath),
      );
    const current = builds
      .filter((build) => Date.parse(build.expiresAt || "") > now)
      .sort((a, b) => Date.parse(b.expiresAt || "") - Date.parse(a.expiresAt || ""))[0];
    managedDeliveryReconciling = true;
    try {
      if (
        current &&
        typeof current.remoteBaseUrl === "string" &&
        !(await dependencies.delivery.canServeManagedLink?.(current.remoteBaseUrl))
      ) {
        const connected = await dependencies.delivery.ensure({
          managed: true,
          ttlMinutes: normalizeDeviceBuildTTLMinutes(current.installTTLMinutes),
          cancelPath: "",
          referenceID: "managed-recovery",
          keepUntil: current.expiresAt || "",
          background: true,
        });
        if (connected.publicBaseUrl !== current.remoteBaseUrl)
          throw new Error("Managed delivery hostname changed.");
      }
      const pending = builds.find(
        (build) =>
          !build.remoteBaseUrl && !build.pendingRenewal && !activeTasks.has(`build:${build.id}`),
      );
      if (pending) {
        const ready = await prepareDelivery(pending, { background: true });
        if (ready.remoteBaseUrl) await dependencies.announceReadyBuild(ready.id);
      }
    } catch (error) {
      deferManagedDelivery(error);
    } finally {
      managedDeliveryReconciling = false;
    }
  }

  /** @param {BuildRecord} build @param {{ resume?: boolean }} [options] */
  async function runBuildPipeline(build, { resume = false } = {}) {
    try {
      if (resume) {
        if (!dependencies.resumeBuild)
          throw new Error("Preserved Debug build resume is unavailable.");
        await dependencies.resumeBuild(build, {
          save: (next) => dependencies.store.save(next),
          readCurrent: () =>
            dependencies.store.get?.(build.id) ||
            dependencies.store.list().find((item) => item.id === build.id),
        });
      } else {
        await dependencies.runBuild(build, {
          save: (next) => dependencies.store.save(next),
          nextBuildNumber: (app, current) => dependencies.store.nextBuildNumber(app, current),
          previousBuilds: dependencies.store.buildStorageHistory?.() || [],
        });
      }
      build.state = "delivering";
      buildLogs(build).push("Preparing install link.");
      dependencies.store.save(build);
      const readyBuild = await prepareDelivery(build);
      await retainTerminalBuild(readyBuild);
      if (readyBuild.delivery?.mode === "managed-tunnel" && !readyBuild.remoteBaseUrl) {
        // Wake the normal helper for a standalone CLI run. The activity
        // projection only sends a ready alert after the install URL exists.
        try {
          await dependencies.announceReadyBuild(readyBuild.id);
        } catch {}
        return readyBuild;
      }
      buildLogs(readyBuild).push("Install link is ready.");
      dependencies.store.save(readyBuild);
      try {
        await dependencies.announceReadyBuild(readyBuild.id);
        delete readyBuild.notification;
      } catch (error) {
        const code = /** @type {{ code?: string }} */ (error)?.code || "";
        const reason = ANNOUNCEMENT_FAILURE_CODES.has(code) ? code : "ANNOUNCE_FAILED";
        buildLogs(readyBuild).push(`Companion announcement could not be confirmed (${reason}).`);
        readyBuild.notification = NOTIFICATION_UNAVAILABLE;
      }
      // A warning cannot fail a usable build, even when persistence is unavailable.
      try {
        dependencies.store.save(readyBuild);
      } catch {}
      return readyBuild;
    } catch (error) {
      if (
        resume &&
        error &&
        typeof error === "object" &&
        "preserveBuildState" in error &&
        error.preserveBuildState === true
      )
        throw error;
      if (hasErrorCode(error, "SWIFT_SIM_BUILD_CANCELLED")) throw error;
      const failure = recordDeviceBuildFailure(build, error, (next) =>
        dependencies.store.save(next),
      );
      if (failure.metadataPersistenceFailed === true) {
        pendingTerminalBuilds.set(build.id, build);
        try {
          dependencies.reportRetentionError?.(
            "The build stopped, but terminal metadata could not be persisted. Persistence will be retried after storage recovers; the build will not restart.",
          );
        } catch {}
      }
      await retainTerminalBuild(build);
      throw failure;
    }
  }

  function flushTerminalBuildFailures() {
    for (const [id, build] of [...pendingTerminalBuilds.entries()].slice(0, 32)) {
      try {
        dependencies.store.save(build);
        pendingTerminalBuilds.delete(id);
      } catch {
        // A full or unavailable filesystem is not a successful state repair.
        // Keep this record for the next already-scheduled maintenance pass.
      }
    }
  }

  /** @param {BuildRecord} build @returns {BuildRecord} */
  function projectBuildState(build) {
    const pending = pendingTerminalBuilds.get(build.id);
    if (!pending) return build;
    // Runtime knowledge may be newer than durable bytes during ENOSPC. Do not
    // project an active build after its task and verified worker have stopped.
    return { ...build, state: "failed", logs: [...(pending.logs || [])] };
  }

  /** @param {BuildRecord} build */
  async function retainTerminalBuild(build) {
    if (!dependencies.artifactRetention) return;
    try {
      await dependencies.artifactRetention.afterTerminalBuild(build);
    } catch {
      try {
        dependencies.reportRetentionError?.(
          pendingTerminalBuilds.has(build.id)
            ? "Device-build artifact retention failed; terminal build metadata is still pending persistence."
            : "Device-build artifact retention failed; build metadata and install state were preserved.",
        );
      } catch {}
    }
  }

  /**
   * @param {string} key
   * @param {BuildRecord} build
   * @param {() => Promise<unknown> | unknown} operation
   * @returns {Promise<unknown>}
   */
  function trackInternal(key, build, operation) {
    return trackRegisteredDeviceBuildTask(activeTasks, key, build, operation);
  }

  /** @param {BuildRecord} build */
  function ensureBuildNotCancelled(build) {
    const cancelPath = build.control?.cancelPath || "";
    if (!cancelPath || !dependencies.pathExists(cancelPath)) return;
    const error = Object.assign(
      new Error("Device build was cancelled while delivery was starting."),
      { code: "SWIFT_SIM_BUILD_CANCELLED" },
    );
    throw error;
  }
}

/** @param {BuildRecord} build */
function buildLogs(build) {
  if (!Array.isArray(build.logs)) build.logs = [];
  return build.logs;
}

/** @param {unknown} value @param {string} name */
function requiredString(value, name) {
  if (!value || typeof value !== "string") throw new Error(`Missing required ${name}.`);
  return value;
}

/** @param {unknown} error @param {string} expected */
function hasErrorCode(error, expected) {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    /** @type {{ code?: unknown }} */ (error).code === expected,
  );
}

/** @param {DeviceBuildRuntimeDependencies} dependencies */
function validateDependencies(dependencies) {
  const required = [
    ["store.create", dependencies?.store?.create],
    ["store.save", dependencies?.store?.save],
    ["store.list", dependencies?.store?.list],
    ["store.nextBuildNumber", dependencies?.store?.nextBuildNumber],
    [
      "store.listDeliveryReferenceCleanupJobs",
      dependencies?.store?.listDeliveryReferenceCleanupJobs,
    ],
    [
      "store.completeDeliveryReferenceCleanupJob",
      dependencies?.store?.completeDeliveryReferenceCleanupJob,
    ],
    ["store.failDeliveryReferenceCleanupJob", dependencies?.store?.failDeliveryReferenceCleanupJob],
    ["delivery.ensure", dependencies?.delivery?.ensure],
    ["delivery.stopGeneration", dependencies?.delivery?.stopGeneration],
    ["delivery.statuses", dependencies?.delivery?.statuses],
    ["pathExists", dependencies?.pathExists],
    ["clock.now", dependencies?.clock?.now],
    ["clock.monotonicMilliseconds", dependencies?.clock?.monotonicMilliseconds],
    ["clock.sleep", dependencies?.clock?.sleep],
    ["capabilityExpiresAt", dependencies?.capabilityExpiresAt],
    ["runBuild", dependencies?.runBuild],
    ["announceReadyBuild", dependencies?.announceReadyBuild],
    ["requestCancellation", dependencies?.requestCancellation],
    ["terminateRecordedWorker", dependencies?.terminateRecordedWorker],
    ["signals.once", dependencies?.signals?.once],
    ["signals.off", dependencies?.signals?.off],
  ];
  for (const [name, implementation] of required) {
    if (typeof implementation !== "function") {
      throw new TypeError(`Device build runtime controller requires ${name}.`);
    }
  }
  if (
    dependencies.artifactRetention !== undefined &&
    typeof dependencies.artifactRetention?.afterTerminalBuild !== "function"
  ) {
    throw new TypeError(
      "Device build runtime controller artifactRetention requires afterTerminalBuild.",
    );
  }
  if (
    dependencies.reportRetentionError !== undefined &&
    typeof dependencies.reportRetentionError !== "function"
  ) {
    throw new TypeError("Device build runtime controller reportRetentionError must be a function.");
  }
}
