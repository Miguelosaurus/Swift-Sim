// @ts-check

import { getSystemErrorMap } from "node:util";

const SYSTEM_ERROR_CODES = new Set([...getSystemErrorMap().values()].map(([code]) => code));

const RECONCILIATION_INTERVAL_MS = 15_000;
const DELIVERY_CLEANUP_INTERVAL_MS = 30_000;
const KEEP_ALIVE_INTERVAL_MS = 60 * 60 * 1_000;
const CONNECTION_DRAIN_GRACE_MS = 1_000;
const FORCE_EXIT_MS = 8_000;
const SHUTDOWN_BUILD_REASON = "Swift Sim helper is shutting down.";

/**
 * @typedef {{
 *   once(event: "close", listener: () => void): unknown,
 *   destroy(): unknown,
 *   setNoDelay?(noDelay?: boolean): unknown,
 * }} HelperSocketLike
 * @typedef {{
 *   on(event: "connection", listener: (socket: HelperSocketLike) => void): unknown,
 *   once(event: "error", listener: (error: unknown) => void): unknown,
 *   off(event: "error", listener: (error: unknown) => void): unknown,
 *   listen(port: number, host: string, listener: () => void): unknown,
 *   close(listener: () => void): unknown,
 *   closeIdleConnections?(): unknown,
 *   closeAllConnections?(): unknown,
 * }} HelperServerLike
 * @typedef {(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) => unknown} HelperRequestListener
 * @typedef {{ unref?(): unknown }} TimerHandle
 * @typedef {{ build: unknown, promise: Promise<unknown> }} ActiveBuildTask
 * @typedef {{ id: string }} ActiveSession
 * @typedef {{
 *   scheduleImmediate(callback: () => void): unknown,
 *   scheduleInterval(callback: () => void, intervalMs: number): TimerHandle,
 *   clearInterval(timer: TimerHandle): void,
 *   scheduleTimeout(callback: () => void, delayMs: number): TimerHandle,
 *   onceSignal(signal: "SIGTERM" | "SIGINT", listener: () => void): void,
 *   exit(code: number): void,
 * }} LifecycleRuntime
 * @typedef {{
 *   createServer(listener: HelperRequestListener): HelperServerLike,
 *   host: string,
 *   port: number,
 *   deviceBuildsOnly: boolean,
 *   recoverInterruptedBuilds(): Promise<unknown>,
 *   scheduleDeliveryCleanup(): unknown,
 *   reconcileRequestedBuilds(): Promise<unknown>,
 *   reconcileLiveDeliveries?: (() => Promise<unknown>) | undefined,
 *   refreshLiveHeartbeat?: (() => Promise<unknown> | undefined) | undefined,
 *   watchLiveDeliveries?: ((wake: () => void) => { refresh(): void, close(): void }) | undefined,
 *   stopLiveDeliveries?: (() => Promise<unknown>) | undefined,
 *   reconcileActivity?: (() => Promise<unknown>) | undefined,
 *   stopActivity?: (() => Promise<unknown>) | undefined,
 *   activeBuildTasks(): ActiveBuildTask[],
 *   cancelBuild(build: unknown, reason: string): unknown,
 *   listSessions(): ActiveSession[],
 *   stopSession(sessionID: string): Promise<unknown>,
 *   closeResources(): void,
 *   log(message: string): void,
 *   reportError(message: string): void,
 *   runtime: LifecycleRuntime,
 * }} HelperServiceLifecycleDependencies
 */

/**
 * Own the explicit helper service lifecycle while route composition remains
 * caller-owned. Compatibility HTTP preloads remain separate until Phase 5.
 *
 * @param {Partial<HelperServiceLifecycleDependencies> & Pick<HelperServiceLifecycleDependencies,
 *   "createServer" | "host" | "port" | "deviceBuildsOnly" | "recoverInterruptedBuilds" |
 *   "scheduleDeliveryCleanup" | "reconcileRequestedBuilds" | "activeBuildTasks" |
 *   "cancelBuild" | "listSessions" | "stopSession"
 * >} dependencies
 */
export function createHelperServiceLifecycle(dependencies) {
  const resolved = resolveDependencies(dependencies);
  /** @type {Set<HelperSocketLike>} */
  const activeSockets = new Set();
  let prepared = false;
  let started = false;
  let shuttingDown = false;
  /** @type {HelperServerLike | undefined} */
  let server;
  /** @type {TimerHandle | undefined} */
  let reconciliationTimer;
  /** @type {TimerHandle | undefined} */
  let deliveryCleanupTimer;
  /** @type {TimerHandle | undefined} */
  let keepAliveTimer;
  /** @type {TimerHandle | undefined} */
  let liveDeliveryTimer;
  /** @type {TimerHandle | undefined} */
  let activityTimer;
  /** @type {{ refresh(): void, close(): void } | undefined} */
  let liveWakeup;
  let liveRunning = false;
  let livePending = false;
  let liveScheduled = false;
  let liveDeferred = false;
  const activityFailures = createFailureReporter(
    "Activity reconciliation",
    "saved updates are preserved",
    (message) => !shuttingDown && resolved.reportError(message),
  );
  const liveFailures = createFailureReporter(
    "Live delivery reconciliation",
    "queued intent is preserved",
    (message) => !shuttingDown && resolved.reportError(message),
  );

  return Object.freeze({
    wakeLive,
    async prepare() {
      if (prepared) return;
      if (started) throw new Error("Helper service lifecycle has already started.");
      await resolved.recoverInterruptedBuilds();
      resolved.runtime.scheduleImmediate(() => {
        void resolved.scheduleDeliveryCleanup();
      });
      prepared = true;
    },

    /** @param {HelperRequestListener} requestListener */
    async start(requestListener) {
      if (!prepared) throw new Error("Helper service lifecycle must be prepared before start.");
      if (started) throw new Error("Helper service lifecycle has already started.");
      if (typeof requestListener !== "function") {
        throw new TypeError("Helper service lifecycle requires a request listener.");
      }
      started = true;
      server = resolved.createServer(requestListener);
      server.on("connection", (socket) => {
        socket.setNoDelay?.(true);
        activeSockets.add(socket);
        socket.once("close", () => activeSockets.delete(socket));
      });

      await listen(server, resolved.host, resolved.port);
      resolved.log(`swift-sim-helper listening at http://${resolved.host}:${resolved.port}`);
      if (resolved.deviceBuildsOnly) {
        resolved.log("Device-build-only gateway ready.");
      } else {
        resolved.log(`Expose simulator sessions privately with: tailscale serve ${resolved.port}`);
      }

      if (!resolved.deviceBuildsOnly) {
        scheduleReconciliation();
        reconciliationTimer = resolved.runtime.scheduleInterval(
          scheduleReconciliation,
          RECONCILIATION_INTERVAL_MS,
        );
        if (resolved.reconcileLiveDeliveries) {
          try {
            liveWakeup = resolved.watchLiveDeliveries?.(wakeLive);
          } catch {
            /* retain the polling fallback */
          }
          reconcileLive();
          liveDeliveryTimer = resolved.runtime.scheduleInterval(() => {
            liveDeferred = false;
            if (liveRunning) void resolved.refreshLiveHeartbeat?.();
            reconcileLive();
          }, 1_000);
          liveDeliveryTimer.unref?.();
        }
        if (resolved.reconcileActivity) {
          const reconcileActivity = () => {
            void resolved
              .reconcileActivity?.()
              .then(activityFailures.succeeded, activityFailures.failed);
          };
          reconcileActivity();
          activityTimer = resolved.runtime.scheduleInterval(reconcileActivity, 5_000);
          activityTimer.unref?.();
        }
      }
      deliveryCleanupTimer = resolved.runtime.scheduleInterval(() => {
        void resolved.scheduleDeliveryCleanup();
      }, DELIVERY_CLEANUP_INTERVAL_MS);
      deliveryCleanupTimer.unref?.();
      keepAliveTimer = resolved.runtime.scheduleInterval(() => {}, KEEP_ALIVE_INTERVAL_MS);

      resolved.runtime.onceSignal("SIGTERM", shutdown);
      resolved.runtime.onceSignal("SIGINT", shutdown);
    },

    shutdown,

    wait() {
      return new Promise(() => {});
    },
  });

  function scheduleReconciliation() {
    void resolved.reconcileRequestedBuilds().catch((error) => {
      resolved.reportError(
        `Device installation reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  function wakeLive() {
    if (shuttingDown || liveDeferred) return;
    livePending = true;
    if (liveRunning || liveScheduled) return;
    liveScheduled = true;
    resolved.runtime.scheduleImmediate(() => {
      liveScheduled = false;
      reconcileLive();
    });
  }

  function reconcileLive() {
    if (shuttingDown || liveDeferred) return;
    try {
      liveWakeup?.refresh();
    } catch {
      /* polling is still available */
    }
    if (liveRunning) {
      livePending = true;
      return;
    }
    liveRunning = true;
    livePending = false;
    void Promise.resolve()
      .then(() => resolved.reconcileLiveDeliveries?.())
      .then((result) => {
        liveFailures.succeeded();
        // An authenticated no-admission race keeps the old polling cadence.
        // Its own queue publication must not create an immediate retry loop.
        liveDeferred = Boolean(
          result &&
          typeof result === "object" &&
          "retryDeferred" in result &&
          result.retryDeferred === true,
        );
      })
      .catch(liveFailures.failed)
      .finally(() => {
        liveRunning = false;
        if (liveDeferred) livePending = false;
        else if (livePending) wakeLive();
      });
  }

  function shutdown() {
    if (shuttingDown || !server) return;
    shuttingDown = true;
    try {
      liveWakeup?.close();
    } catch {
      /* shutdown must continue */
    }
    if (reconciliationTimer) resolved.runtime.clearInterval(reconciliationTimer);
    if (deliveryCleanupTimer) resolved.runtime.clearInterval(deliveryCleanupTimer);
    if (keepAliveTimer) resolved.runtime.clearInterval(keepAliveTimer);
    if (liveDeliveryTimer) resolved.runtime.clearInterval(liveDeliveryTimer);
    if (activityTimer) resolved.runtime.clearInterval(activityTimer);

    for (const { build } of resolved.activeBuildTasks()) {
      resolved.cancelBuild(build, SHUTDOWN_BUILD_REASON);
    }
    server.closeIdleConnections?.();

    let serverClosed = false;
    let sessionsStopped = false;
    let finalized = false;
    const maybeExit = () => {
      if (!serverClosed || !sessionsStopped || finalized) return;
      finalized = true;
      try {
        resolved.closeResources();
        resolved.runtime.exit(0);
      } catch {
        try {
          resolved.reportError("Helper resource close failed.");
        } catch {
          // Resource-close failure still requires a deterministic nonzero exit.
        }
        resolved.runtime.exit(1);
      }
    };
    server.close(() => {
      serverClosed = true;
      maybeExit();
    });

    const sessions = resolved.listSessions();
    const buildTasks = resolved.activeBuildTasks().map(({ promise }) => promise);
    void Promise.allSettled([
      ...(resolved.stopLiveDeliveries ? [resolved.stopLiveDeliveries()] : []),
      ...(resolved.stopActivity ? [resolved.stopActivity()] : []),
      ...sessions.map((session) => resolved.stopSession(session.id)),
      ...buildTasks,
    ]).finally(() => {
      sessionsStopped = true;
      maybeExit();
    });

    const closeTimer = resolved.runtime.scheduleTimeout(() => {
      for (const socket of activeSockets) socket.destroy();
      server?.closeAllConnections?.();
    }, CONNECTION_DRAIN_GRACE_MS);
    closeTimer.unref?.();
    const forceTimer = resolved.runtime.scheduleTimeout(
      () => resolved.runtime.exit(1),
      FORCE_EXIT_MS,
    );
    forceTimer.unref?.();
  }
}

/**
 * Background loops retry every few seconds, so a persistent fault would repeat
 * one line thousands of times. Report the first failure, a changed cause, a
 * logarithmic reminder (10, 100, 1000 attempts) and the recovery. Messages carry
 * only an error code or class name: these errors can embed tokens and paths.
 *
 * @param {string} subject @param {string} preserved @param {(message: string) => unknown} report
 */
function createFailureReporter(subject, preserved, report) {
  let failures = 0;
  let lastCause = "";
  return Object.freeze({
    succeeded() {
      if (failures > 0)
        report(`${new Date().toISOString()} ${subject} recovered after ${attempts(failures)}.`);
      failures = 0;
      lastCause = "";
    },
    /** @param {unknown} error */
    failed(error) {
      const cause = failureCause(error);
      failures += 1;
      const changed = cause !== lastCause;
      lastCause = cause;
      if (!changed && !/^10*$/.test(String(failures))) return;
      const count = failures > 1 ? `, ${attempts(failures)} so far` : "";
      report(`${new Date().toISOString()} ${subject} failed (${cause}${count}); ${preserved}.`);
    },
  });
}

/** @param {number} count */
function attempts(count) {
  return count === 1 ? "1 failed attempt" : `${count} failed attempts`;
}

/** @param {unknown} error */
function failureCause(error) {
  const fields = /** @type {{ code?: unknown, errstr?: unknown }} */ (
    error && typeof error === "object" ? error : {}
  );
  const { code, errstr } = fields;
  if (
    code === "ERR_SQLITE_ERROR" &&
    /^(?:database is locked|database is busy|database or disk is full|disk I\/O error|attempt to write a readonly database|database disk image is malformed|unable to open database file)$/.test(
      String(errstr),
    )
  ) {
    return `SQLite: ${errstr}`;
  }
  if (
    typeof code === "string" &&
    (SYSTEM_ERROR_CODES.has(code) ||
      /^(?:ERR_|SWIFT_SIM_|ACTIVITY_|QUEUE_|LIVE_)[A-Z_]{1,60}$/.test(code))
  )
    return code;
  const name = error instanceof Error ? error.name : "";
  if (/^(?:Type|Range|Syntax|Reference|URI|Eval|Aggregate|Assertion)Error$/.test(name)) return name;
  return "unexpected error";
}

/** @param {HelperServerLike} server @param {string} host @param {number} port */
function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(undefined);
    });
  });
}

/**
 * @param {Partial<HelperServiceLifecycleDependencies> & Pick<HelperServiceLifecycleDependencies,
 *   "createServer" | "host" | "port" | "deviceBuildsOnly" | "recoverInterruptedBuilds" |
 *   "scheduleDeliveryCleanup" | "reconcileRequestedBuilds" | "activeBuildTasks" |
 *   "cancelBuild" | "listSessions" | "stopSession"
 * >} dependencies
 * @returns {HelperServiceLifecycleDependencies}
 */
function resolveDependencies(dependencies) {
  const runtime = dependencies.runtime || defaultRuntime();
  const resolved = {
    ...dependencies,
    closeResources: dependencies.closeResources || (() => {}),
    log: dependencies.log || ((message) => console.log(message)),
    reportError: dependencies.reportError || ((message) => console.error(message)),
    runtime,
  };
  const requiredFunctions = [
    ["createServer", resolved.createServer],
    ["recoverInterruptedBuilds", resolved.recoverInterruptedBuilds],
    ["scheduleDeliveryCleanup", resolved.scheduleDeliveryCleanup],
    ["reconcileRequestedBuilds", resolved.reconcileRequestedBuilds],
    ["activeBuildTasks", resolved.activeBuildTasks],
    ["cancelBuild", resolved.cancelBuild],
    ["listSessions", resolved.listSessions],
    ["stopSession", resolved.stopSession],
    ["closeResources", resolved.closeResources],
    ["log", resolved.log],
    ["reportError", resolved.reportError],
  ];
  for (const [name, implementation] of requiredFunctions) {
    if (typeof implementation !== "function") {
      throw new TypeError(`Helper service lifecycle requires ${name}.`);
    }
  }
  if (!resolved.host || typeof resolved.host !== "string") {
    throw new TypeError("Helper service lifecycle requires host.");
  }
  if (!Number.isFinite(resolved.port)) {
    throw new TypeError("Helper service lifecycle requires port.");
  }
  validateRuntime(runtime);
  return /** @type {HelperServiceLifecycleDependencies} */ (resolved);
}

/** @returns {LifecycleRuntime} */
function defaultRuntime() {
  return {
    scheduleImmediate: (callback) => setImmediate(callback),
    scheduleInterval: (callback, intervalMs) => setInterval(callback, intervalMs),
    clearInterval: (timer) => clearInterval(/** @type {NodeJS.Timeout} */ (timer)),
    scheduleTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    onceSignal: (signal, listener) => process.once(signal, listener),
    exit: (code) => process.exit(code),
  };
}

/** @param {LifecycleRuntime} runtime */
function validateRuntime(runtime) {
  const required = [
    ["scheduleImmediate", runtime?.scheduleImmediate],
    ["scheduleInterval", runtime?.scheduleInterval],
    ["clearInterval", runtime?.clearInterval],
    ["scheduleTimeout", runtime?.scheduleTimeout],
    ["onceSignal", runtime?.onceSignal],
    ["exit", runtime?.exit],
  ];
  for (const [name, implementation] of required) {
    if (typeof implementation !== "function") {
      throw new TypeError(`Helper service lifecycle runtime requires ${name}.`);
    }
  }
}
