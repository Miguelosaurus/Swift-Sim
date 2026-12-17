#!/usr/bin/env node
import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, URL } from "node:url";
import { ServeSimError } from "../src/serveSimAdapter.js";
import {
  buildCapabilityExpiresAt,
  deviceDeliveryRequestAllowed,
} from "../src/deviceDelivery.js";
import {
  buildManifest,
  deviceBuildLinks,
  publicDeviceApp,
  publicDeviceBuild,
  requestDeviceBuildCancellation,
  runDeviceBuild,
  resumeDeviceBuild,
  terminateRecordedDeviceBuildWorker,
} from "../src/deviceBuilder.js";
import {
  badRequest,
  notFound,
  readJson,
} from "../src/http.js";
import { buildCompanionLinks, buildPairingLinks, publicSession } from "../src/links.js";
import { externalRequestBase } from "../src/requestOrigin.js";
import { claimDeviceVerification } from "../src/deviceVerificationGate.js";
import { createDeviceInstallationReconciliationCoordinator, installationVerificationCandidates } from "../src/http/deviceInstallationReconciliationCoordinator.js";
import { createHelperServiceLifecycle } from "../src/http/helperServiceLifecycle.js";
import { createNodeLiveDeliveryWakeup } from "../src/infrastructure/nodeLiveDeliveryWakeup.js";
import { createDeviceAppApplicationService } from "../src/http/deviceAppApplicationService.js";
import { handleDeviceAppRoutes } from "../src/http/deviceAppRoutes.js";
import { createDeviceBuildCommandApplicationService } from "../src/http/deviceBuildCommandApplicationService.js";
import { handleDeviceBuildCommandRoutes } from "../src/http/deviceBuildCommandRoutes.js";
import { createDeviceBuildCapabilityApplicationService } from "../src/http/deviceBuildCapabilityApplicationService.js";
import { admitIPA } from "../src/deviceBuildHandoff.js";
import { handleDeviceBuildCapabilityRoutes } from "../src/http/deviceBuildCapabilityRoutes.js";
import { createHelperControlApplicationService } from "../src/http/helperControlApplicationService.js";
import { handleHelperControlRoutes } from "../src/http/helperControlRoutes.js";
import { createPairingPageApplicationService } from "../src/http/pairingPageApplicationService.js";
import { renderPairingPage } from "../src/http/pairingPageRenderer.js";
import {
  appleAppSiteAssociation,
  renderDeviceBuildFallbackPage,
  renderSessionFallbackPage,
} from "../src/http/helperPresentation.js";
import { handlePairingPageRoutes } from "../src/http/pairingPageRoutes.js";
import { createSessionHttpApplicationService } from "../src/http/sessionHttpApplicationService.js";
import { handleSessionRoutes } from "../src/http/sessionRoutes.js";
import { createCompatibilityHelperRuntime } from "../src/infrastructure/compatibilityHelperRuntime.js";
import { migrateToSqliteAutomatically } from "../src/persistence/phase4AutomaticMigration.js";
import { runExtractedHelperCommand } from "../src/helperCliRuntime.js";
import { dispatchCompatibilityCommand } from "../src/commands/compatibilityCommands.js";
import { createSessionRuntimeController } from "../src/sessionRuntimeController.js";
import { createDeviceBuildRuntimeController } from "../src/deviceBuildRuntimeController.js";
import { createDeviceBuildArtifactRetentionCompatibility } from "../src/deviceBuildArtifactRetentionCompatibility.js";
import { createSetupStatusService } from "../src/commands/setupStatusService.js";
import { installedAppObservation } from "../src/deviceInventory.js";
import { fetchRuntimeHealth } from "../src/runtimeHealth.js";
import { liveDeliveryService } from "../src/liveDeliveryService.js";
import { liveRuntimeLockManager } from "../src/liveEngineLifecycleLock.js";
import { queuedLiveEngineControl } from "../src/liveReload.js";
import { createActivityStore } from "../src/activityStore.js";
import { createInstallPresentationReader } from "../src/installPresentationReader.js";
import { createActivityService, activityBuildView, activityLiveDeliveryView } from "../src/activityService.js";
import { handleActivityRoutes } from "../src/http/activityRoutes.js";
import { liveBinaryMatches } from "../src/liveBinaryIdentity.js";
import { createRemoteLaunchVerifier, createQualifiedLaunchCaptureReader } from "../src/remoteLaunchVerification.js";
import { NodeCommandRunner } from "../src/infrastructure/nodeCommandRunner.js";
import { createDeviceBuildArtifactAuditCompatibility } from "../src/deviceBuildArtifactAuditCompatibility.js";
import {
  deviceBuildArtifactAuditCommandIsSupported,
  dispatchDeviceBuildArtifactAuditCommand,
} from "../src/commands/deviceBuildArtifactAuditCommand.js";

const DEFAULT_PORT = Number(process.env.SWIFT_SIM_PORT || 47217);
const DEFAULT_HOST = process.env.SWIFT_SIM_HOST || "127.0.0.1";

let store;
let deviceBuildStore;
let deviceDelivery;
let pairingStore;
let pairingInviteStore;
let simulatorProfiles;
let deviceInventory;
let adapter;
let transports;
let sessionRuntime;
let deviceBuildRuntime;
let appDeliveryStatus;
let remoteLaunchVerifier;
let setupStatusRuntime;
let clock;
let compatibilityRuntimeInitialized = false;
let deviceBuildArtifactRetention;

export async function runCompatibilityHelper(argv = process.argv.slice(2), lifecycle = {}) {
  if (await runExtractedHelperCommand(argv)) return;
  if (deviceBuildArtifactAuditCommandIsSupported(argv[0])) {
    const commandRunner = new NodeCommandRunner({ spawn, spawnSync });
    const audit = createDeviceBuildArtifactAuditCompatibility({
      legacyPath: join(homedir(), ".swift-sim", "device-builds.json"),
      commandRunner,
      environmentNames: () => Object.keys(process.env),
    });
    await dispatchDeviceBuildArtifactAuditCommand({
      argv,
      inspect: () => audit.inspect(),
    });
    return;
  }
  initializeCompatibilityRuntime(lifecycle);
  await main(argv);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCompatibilityHelper().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

function initializeCompatibilityRuntime({ announceReadyBuild } = {}) {
  if (compatibilityRuntimeInitialized) return;
  const runtime = createCompatibilityHelperRuntime();
  store = runtime.store;
  deviceBuildStore = runtime.deviceBuildStore;
  deviceDelivery = runtime.deviceDelivery;
  pairingStore = runtime.pairingStore;
  pairingInviteStore = runtime.pairingInviteStore;
  simulatorProfiles = runtime.simulatorProfiles;
  deviceInventory = runtime.deviceInventory;
  adapter = runtime.adapter;
  transports = runtime.transports;
  clock = runtime.clock;
  sessionRuntime = createSessionRuntimeController({
    store,
    transports,
    adapter,
    defaultTransportPreference,
    idGenerator: runtime.idGenerator,
    clock: runtime.clock,
  });
  deviceBuildArtifactRetention = createDeviceBuildArtifactRetentionCompatibility({
    deviceBuildStore,
    clock: runtime.clock,
    commandRunner: new NodeCommandRunner({ spawn, spawnSync }),
  });
  deviceBuildRuntime = createDeviceBuildRuntimeController({
    store: deviceBuildStore,
    artifactRetention: deviceBuildArtifactRetention,
    announceReadyBuild: async (buildID) => {
      await announceReadyBuild(buildID, {
        listBuilds: () => deviceBuildStore.list(),
        loadPairing: () => pairingStore.current(),
      });
    },
    reportRetentionError: (message) => console.error(message),
    privateDeliveryBaseUrl: async () => {
      const setup = await setupStatusRuntime?.setupStatus({ host: DEFAULT_HOST, port: DEFAULT_PORT });
      return setup?.ok ? setup.tailscaleServe?.remoteBaseUrl || "" : "";
    },
    delivery: deviceDelivery,
    pathExists: existsSync,
    clock: runtime.clock,
    capabilityExpiresAt: buildCapabilityExpiresAt,
    runBuild: runDeviceBuild,
    resumeBuild: resumeDeviceBuild,
    requestCancellation: requestDeviceBuildCancellation,
    terminateRecordedWorker: terminateRecordedDeviceBuildWorker,
    signals: {
      once: (signal, listener) => process.once(signal, listener),
      off: (signal, listener) => process.off(signal, listener),
    },
  });
  const commandRunner = new NodeCommandRunner({ spawn, spawnSync });
  setupStatusRuntime = createSetupStatusService({
    commandRunner,
    pathExists: existsSync,
    homeDirectory: homedir,
    environmentNames: () => Object.keys(process.env),
    preferredTailscaleMode: () => process.env.SWIFT_SIM_TAILSCALE_MODE || "",
    fetchImpl: fetchRuntimeHealth,
    inspectTransports,
    deviceDeliveryStatus: () => deviceDelivery.status(),
    defaultTransportPreference,
  });
  compatibilityRuntimeInitialized = true;
}

async function main(argv) {
  if (argv[0] === "app-testing-command") {
    const service = await testingRequests();
    try { console.log(JSON.stringify(await service.command(argv.slice(1)))); }
    catch { console.log(JSON.stringify({ schemaVersion: 1, outcome: "needs-user-action", code: "APP_CONTROL_REQUEST_UNAVAILABLE", guidance: "This testing request could not be created or verified. Check the selected app, phone notification registration and testing setup." })); }
    return;
  }
  if (argv[0] === "prune-build-caches") {
    if (argv.slice(1).some(value => value !== "--apply") || argv.length > 2) throw new Error("Use prune-build-caches [--apply]. Without --apply, no cache is removed.");
    const service = deviceBuildArtifactRetention.compilerCaches;
    const plan = service.plan();
    console.log(JSON.stringify(argv.includes("--apply") ? await service.apply(plan) : {
      version: plan.version, dryRun: true, keepRecent: plan.keepRecent,
      candidates: plan.candidates.map(({ buildID }) => ({ buildID })), skipped: plan.skipped,
    }, null, 2));
    return;
  }
  const handled = await dispatchCompatibilityCommand({
    argv,
    defaultHost: DEFAULT_HOST,
    defaultPort: DEFAULT_PORT,
    services: {
      serve,
      startSession: (values) => sessionRuntime.startOrReuseSession(values, { includeCodexMetadata: true }),
      companionLink({ sessionId, token, remoteBaseUrl }) {
        const session = store.get(sessionId);
        if (!session) throw new Error("Unknown session id.");
        ensureToken(session, token);
        return buildCompanionLinks(session, remoteBaseUrl);
      },
      setupStatus: (values) => setupStatusRuntime.setupStatus(values),
      async buildDevice(values) {
        const notifyInstall =
          values["notify-install"] === true
            ? true
            : values["defer-install-alert"] === true
              ? false
              : true;
        const build = await deviceBuildRuntime.createBuild({ ...values, "notify-install": notifyInstall });
        await deviceBuildRuntime.runCliBuild(build);
        return projectDeviceBuild(build);
      },
      async resumeDeviceBuild({ buildId }) {
        return projectDeviceBuild(await deviceBuildRuntime.resumeCliBuild(buildId));
      },
      async stopSession({ sessionId, token }) {
        const session = store.get(sessionId);
        if (!session) throw new Error("Unknown session id.");
        ensureToken(session, token);
        await sessionRuntime.stopSession(session.id);
        return { stopped: true, sessionId: session.id };
      },
    },
  });
  if (!handled) {
    const [command = "serve"] = argv;
    throw new Error(`Unknown command: ${command}`);
  }
}

async function serve({ host, port, deviceBuildsOnly = false }) {
  const activity = deviceBuildsOnly ? null : createActivityService({
    store: createActivityStore({ lockManager: liveRuntimeLockManager }),
    getPairing: () => {
      const pairing = pairingStore.current();
      return { epoch: createHash("sha256").update(pairing.token).digest("hex"), installationId: pairing.installationID };
    },
    readInstallPresentations: createInstallPresentationReader(),
    listBuilds: () => deviceBuildStore.readOnly(activityBuildView),
    listLiveDeliveries: () => activityLiveDeliveryView(liveDeliveryService().queue),
    wakeLiveReadiness: () => lifecycle.wakeLive(),
  });
  appDeliveryStatus = activity ? appID => activity.deliveryStatusForApp(appID) : null;
  remoteLaunchVerifier = deviceBuildsOnly ? null : createRemoteLaunchVerifier({
    listBuilds: () => deviceBuildStore.list(),
    listObservedBuilds: () => deviceBuildStore.readOnly(state => [...state.builds.values()].map(build => ({
      id: build.id, state: build.state, configuration: build.configuration, createdAt: build.createdAt,
      origin: build.origin, externalBuild: build.externalBuild, project: build.project, scheme: build.scheme,
      app: { bundleIdentifier: build.app?.bundleIdentifier, teamID: build.app?.teamID, version: build.app?.version, build: build.app?.build },
      liveReload: { recovery: { provenance: { binaryIdentity: build.liveReload?.recovery?.provenance?.binaryIdentity } } },
    }))),
    readCapture: createQualifiedLaunchCaptureReader(join(homedir(), ".swift-sim", "live", "compilations.json")),
    inspectClient: async (capture) => {
      const status = await queuedLiveEngineControl({ action: "status" }, { timeoutMs: 1_200 });
      if (!status?.success || status.data?.has_connected_client !== true) return { status, registration: null };
      if (!liveBinaryMatches(capture.binaryIdentity, status.data.client_identity)) return { status, registration: null };
      const binding = capture.registration;
      const registration = await queuedLiveEngineControl({ action: "compilation_registration_status", registration_id: binding.requestId, map_digest: binding.mapDigest, provenance_digest: binding.provenanceDigest, expected_engine_nonce: binding.engineNonce }, { timeoutMs: 1_200 });
      return { status, registration };
    },
    saveConfirmation: (buildID, proof) => deviceBuildStore.saveLaunchConfirmation(buildID, proof),
    now: () => clock.now().getTime(),
  });
  let activityTurn;
  let activityStopping = false;
  const reconcileActivity = () => {
    if (activityStopping || !activity) return Promise.resolve();
    activityTurn ||= (async () => {
      try { await remoteLaunchVerifier?.runOnce(); }
      catch { console.error("Remote launch confirmation is unavailable; prior evidence is retained."); }
      if (!activityStopping) await activity.runOnce();
    })().finally(() => { activityTurn = null; });
    return activityTurn;
  };
  const deviceInstallationReconciler = createDeviceInstallationReconciliationCoordinator({
    listBuilds: () => deviceBuildStore.readOnly(state => installationVerificationCandidates(
      [...state.builds.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))), () => clock.now().getTime())),
    verifyBuild: (build) => verifyDeviceBuild(build),
    saveVerification: (buildID, verification) => deviceBuildStore.saveVerification(buildID, verification),
    nowMs: () => clock.now().getTime(),
    nowIso: () => clock.now().toISOString(),
  });
  const lifecycle = createHelperServiceLifecycle({
    createServer,
    host,
    port,
    deviceBuildsOnly,
    recoverInterruptedBuilds: () => deviceBuildRuntime.recoverInterruptedBuilds(),
    scheduleDeliveryCleanup: async () => {
      await deviceBuildRuntime.scheduleDeliveryCleanup();
      const { maintainForegroundJournal } = await import("../src/buildDelivery.js");
      await maintainForegroundJournal().catch(() => {});
    },
    reconcileRequestedBuilds: () => deviceInstallationReconciler.runOnce(),
    reconcileLiveDeliveries: () => liveDeliveryService().runOnce(),
    refreshLiveHeartbeat: () => liveDeliveryService().refreshHeartbeat(),
    watchLiveDeliveries: (onChange) => createNodeLiveDeliveryWakeup({ rootPath: liveDeliveryService().queue.rootPath, onChange }),
    stopLiveDeliveries: () => liveDeliveryService().stop(),
    reconcileActivity: activity ? reconcileActivity : undefined,
    stopActivity: activity ? async () => {
      activityStopping = true;
      await Promise.all([activity.stop(), remoteLaunchVerifier?.stop()]);
      await activityTurn?.catch(() => {});
    } : undefined,
    activeBuildTasks: () => deviceBuildRuntime.activeTasks(),
    cancelBuild: (build, reason) => deviceBuildRuntime.cancelBuild(build, reason),
    listSessions: () => (typeof store.list === "function" ? store.list() : []),
    stopSession: (sessionID) => sessionRuntime.stopSession(sessionID),
  });
  await lifecycle.prepare();
  // Ensure the pairing credential exists, then move legacy JSON state to SQLite
  // once.
  try {
    pairingStore.current();
    migrateToSqliteAutomatically({ spawn: spawnSync, log: (line) => console.error(line) });
  } catch (error) {
    console.error(`Swift Sim could not inspect its local state format: ${error instanceof Error ? error.message : error}`);
  }
  const deviceAppService = createDeviceAppApplicationService({
    pairingTokenMatches,
    listBuilds: () => deviceBuildStore.list(),
    projectBuild: projectDeviceBuild,
    listApps: (options) => deviceBuildStore.listApps(options),
    observeInstalledApps: (req, url) => deviceInventory.observeInstalledApps(
      req.headers["x-swift-sim-inventory-device"],
      bearerToken(req) || url.searchParams.get("token"),
    ),
    projectApp: projectDeviceApp,
    getApp: (appID) => deviceBuildStore.getApp(appID),
    setAppArchived: (appID, archived) => deviceBuildStore.setAppArchived(appID, archived),
    findRebuild: (options) => deviceBuildStore.findRebuild(options),
    latestReusableBuildForApp: (appID) => deviceBuildStore.latestReusableBuildForApp(appID),
    pathExists: existsSync,
    createRebuild: (source, options) => deviceBuildStore.createRebuild(source, {
      ...options, delivery: deviceBuildRuntime.defaultDeliveryMode(),
    }),
    startBuild: (build) => deviceBuildRuntime.startBuild(build),
    deleteApp: (appID, options) => deviceBuildStore.deleteApp(appID, options),
    drainDeliveryReferences: () => deviceBuildRuntime.drainDeliveryReferences(),
  });
  const deviceBuildCommandService = createDeviceBuildCommandApplicationService({
    pairingTokenMatches,
    createBuild: (values) => deviceBuildRuntime.createBuild(values),
    startBuild: (build) => deviceBuildRuntime.startBuild(build),
    getBuild: (buildID) => deviceBuildStore.get(buildID),
    pathExists: existsSync,
    renewInstallLink: (buildID, options) => deviceBuildStore.renewInstallLink(buildID, options),
    trackTask: (key, build, operation) => deviceBuildRuntime.trackTask(key, build, operation),
    prepareDelivery: (build, options) => deviceBuildRuntime.prepareDelivery(build, options),
    saveBuild: (build) => deviceBuildStore.save(build),
    projectBuild: projectDeviceBuild,
  });
  const deviceBuildCapabilityService = createDeviceBuildCapabilityApplicationService({
    admitIPA: (id, token) => admitIPA(deviceBuildStore, id, token),
    pairedMacEnabled: !deviceBuildsOnly,
    pairingTokenMatches,
    getBuild: (buildID) => deviceBuildStore.get(buildID),
    saveBuild: (build) => deviceBuildStore.save(build),
    markInstallRequested: (buildID, options) => deviceBuildStore.markInstallRequested(buildID, options),
    saveVerification: (buildID, verification) => deviceBuildStore.saveVerification(buildID, verification),
    verifyBuild: verifyDeviceBuild,
    claimVerification: claimDeviceVerification,
    projectBuild: projectDeviceBuild,
    buildLinks: deviceBuildLinks,
    buildManifest,
    renderInstallPage: (build) => renderDeviceBuildFallbackPage({
      build,
      links: deviceBuildLinks(build, build.remoteBaseUrl),
    }),
    now: () => clock.now().getTime(),
  });
  const helperControlService = createHelperControlApplicationService({
    pairingTokenMatches,
    association: () => appleAppSiteAssociation(
      process.env.SWIFT_SIM_IOS_APP_ID || "TEAMID.dev.local.SwiftSimCompanion",
    ),
    inspectServeSim: () => adapter.inspect(),
    defaultTransport: defaultTransportPreference,
    inspectTransports,
    pairingTokenMatchesQuery: (token) => pairingStore.tokenMatches(token),
    pairingStatus: () => pairingStore.status(),
    currentPairing: () => pairingStore.current(),
    claimToken: bearerToken,
    claimInvite: (invite, clientNonce, pairing) => pairingInviteStore.claim(invite, clientNonce, pairing),
    rotatePairing: () => pairingStore.rotate(),
    pairingLinks: buildPairingLinks,
  });
  const pairingPageService = createPairingPageApplicationService({
    currentPairing: () => pairingStore.current(),
    inspectInvite: (invite, pairing) => pairingInviteStore.inspect(invite, pairing),
    tokenMatches: (token) => pairingStore.tokenMatches(token),
    requestBase: externalRequestBase,
    renderPage: renderPairingPage,
  });
  const sessionRouteService = createSessionHttpApplicationService({
    pairingTokenMatches,
    getSession: (sessionId) => store.get(sessionId),
    tokenMatches,
    projectSession: publicSession,
    startSession: ({ remoteBaseUrl, ...values }) => sessionRuntime.startOrReuseSession({
      ...values,
      "remote-base-url": remoteBaseUrl,
    }),
    stopSession: (sessionID) => sessionRuntime.stopSession(sessionID),
    sessionLinks: (session) => buildCompanionLinks(session, session.remoteBaseUrl),
    streamSession: (res, session) => sessionRuntime.proxyStream(res, session),
    frameMask: (session) => simulatorProfiles.readMask(session.simulatorUDID),
    typeText: (session, text) => sessionRuntime.typeIntoSimulator(session, text),
    sendKey: (session, key) => sessionRuntime.sendNamedKey(session, key),
    tap: (session, x, y) => sessionRuntime.tapSimulator(session, x, y),
    gesture: (session, event) => sessionRuntime.sendGesture(session, event),
    multitouch: (session, event) => sessionRuntime.sendMultiTouch(session, event),
    control: (session, control) => sessionRuntime.sendControl(session, control),
    sessionPage: (session) => renderSessionFallbackPage(
      buildCompanionLinks(session, session.remoteBaseUrl),
    ),
  });
  let cachedTestingRequestsPromise = null;
  let cachedTestingRoutesPromise = null;
  const getTestingRoutes = () =>
    (cachedTestingRoutesPromise ||= import("../optional/app-control/requests.js").catch((err) => {
      cachedTestingRoutesPromise = null;
      throw err;
    }));
  const getTestingService = () =>
    (cachedTestingRequestsPromise ||= testingRequests().catch((err) => {
      cachedTestingRequestsPromise = null;
      throw err;
    }));
  const requestListener = async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host}`);

      if (deviceBuildsOnly && !deviceDeliveryRequestAllowed(req.method, url.pathname)) {
        return notFound(res, "Not found.");
      }

      if (url.pathname.startsWith("/api/app-testing/")) {
        if (!pairingTokenMatches(req, url)) return badRequest(res, 401, "Connect the paired Mac to use app testing.");
        const [{ handleTestingRequestRoutes }, service] = await Promise.all([
          getTestingRoutes(),
          getTestingService(),
        ]);
        await handleTestingRequestRoutes({ req, res, url, authorize: pairingTokenMatches,
          service, privateHelper: !deviceBuildsOnly,
          installationId: () => pairingStore.current().installationID });
        return;
      }

      if (activity && await handleActivityRoutes({ req, res, url, service: activity, authorize: pairingTokenMatches, privateHelper: !deviceBuildsOnly })) return;

      if (await handleHelperControlRoutes({ req, res, url, service: helperControlService })) return;

      if (await handleSessionRoutes({ req, res, url, service: sessionRouteService })) return;
      if (await handleDeviceAppRoutes({ req, res, url, service: deviceAppService })) return;
      if (await handleDeviceBuildCommandRoutes({ req, res, url, service: deviceBuildCommandService })) return;
      if (await handleDeviceBuildCapabilityRoutes({ req, res, url, service: deviceBuildCapabilityService })) return;

      if (await handlePairingPageRoutes({ req, res, url, service: pairingPageService })) return;

      return notFound(res, "Not found.");
    } catch (error) {
      const status = error instanceof ServeSimError ? 502 : 400;
      return badRequest(res, status, error instanceof Error ? error.message : String(error));
    }
  };
  await lifecycle.start(requestListener);
  await lifecycle.wait();
}

async function testingRequests() {
  const { createTestingRequests } = await import("../optional/app-control/requests.js");
  const runner = new NodeCommandRunner({ spawn, spawnSync });
  return createTestingRequests({
    authority: () => { const pairing = pairingStore.current(); return {
      epoch: createHash("sha256").update(pairing.token).digest("hex"), installationId: pairing.installationID,
    }; },
    builds: () => deviceBuildStore.readOnly(activityBuildView),
    run: (request) => runner.run(request), lockManager: liveRuntimeLockManager,
  });
}

async function verifyDeviceBuild(build) {
  try { await remoteLaunchVerifier?.runOnce(); } catch { /* Device inventory remains available without the live engine. */ }
  const current = deviceBuildStore.get(build.id);
  if (current?.installation?.state === "launch-confirmed") {
    const installation = current.installation;
    return { state: "launch-confirmed", source: "live-client", verifiedAt: installation.verifiedAt, launchConfirmedAt: installation.launchConfirmedAt, lastSeenAt: installation.lastSeenAt, devices: [] };
  }
  if (build.origin === "xcode") return { state: "unknown", source: "exact-binary-required", verifiedAt: "", devices: [] };
  return deviceInventory.verifyApp(build.app.bundleIdentifier, {
    version: build.app.version,
    build: build.app.build,
  });
}

async function inspectTransports() {
  return Object.fromEntries(await Promise.all(
    Object.entries(transports).map(async ([id, transport]) => [id, await transport.inspect()])
  ));
}

function defaultTransportPreference() {
  return process.env.SWIFT_SIM_TRANSPORT || "auto";
}

function secretsMatch(expectedValue, actualValue) {
  if (!expectedValue || !actualValue) return false;
  const expected = Buffer.from(String(expectedValue));
  const actual = Buffer.from(String(actualValue));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function ensureToken(session, token) {
  if (!tokenMatches(session, token)) throw new Error("Invalid session token.");
}

function pairingTokenMatches(req, url) {
  return pairingStore.tokenMatches(bearerToken(req) || url.searchParams.get("token"));
}

function bearerToken(req) {
  const header = req.headers.authorization || "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
}

function tokenMatches(session, token) {
  return secretsMatch(session?.token, token);
}

function projectDeviceBuild(build) {
  return publicDeviceBuild(deviceBuildRuntime.projectBuildState(build));
}

function projectDeviceApp(app, inventory) {
  const projected = publicDeviceApp({ ...app, builds: (app.builds || []).map((build) => deviceBuildRuntime.projectBuildState(build)) });
  const detectedBuild = remoteLaunchVerifier?.detectedBuildFor(app);
  const deliveryStatus = appDeliveryStatus?.(app.id);
  const installedApp = installedAppObservation(inventory, app);
  return { ...projected, ...(deliveryStatus ? { deliveryStatus } : {}),
    ...(detectedBuild ? { detectedBuild } : {}), ...(installedApp ? { installedApp } : {}) };
}
