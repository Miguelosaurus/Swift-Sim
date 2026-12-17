#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, cpSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import packageJSON from "../../package.json" with { type: "json" };

const loadLiveReload = () => import("../src/liveReload.js");
const loadDeliveryService = () => import("../src/liveDeliveryService.js");
const loadHelperDeliveryReadiness = () => import("../src/helperDeliveryReadiness.js");

const runtimeRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const packageRoot = basename(runtimeRoot) === "dist" ? dirname(runtimeRoot) : runtimeRoot;
const helperPath = join(runtimeRoot, "mac-helper", "bin", "swift-sim-helper.js");
const helperEntryPath = join(runtimeRoot, "mac-helper", "bin", "swift-sim-helper-entry.js");
const helperBaseURL = `http://127.0.0.1:${Number(process.env.SWIFT_SIM_PORT || 47217)}`;
// The npm package keeps compiled runtime under dist/ and integrations at the
// package root. Homebrew may still override this for its libexec layout, but
// npm-installed .bin/swift-sim is correct without that environment variable.
const marketplaceRoot = process.env.SWIFT_SIM_MARKETPLACE_ROOT || packageRoot;
const marketplaceName = "swift-sim";
const pluginName = "swift-sim-companion";
const skillName = "remote-simulator-companion";
const packagedSkillDirectory = join(marketplaceRoot, "plugins", pluginName, "skills", skillName);

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

async function main() {
  const [command = "help", ...args] = process.argv.slice(2);

  if (["help", "-h", "--help"].includes(command)) return printHelp();
  if (["version", "-v", "--version"].includes(command)) return console.log(packageJSON.version);

  if (command === "setup") return setup(args);
  if (command === "link-inventory-device") return linkInventoryDevice(args);
  if (command === "doctor" || command === "status") return doctor(args);
  if (command === "update") return update();
  if (command === "app-control") {
    const { runAppControlCli } = await import("../src/appControlCli.js");
    const { NodeCommandRunner } = await import("../src/infrastructure/nodeCommandRunner.js");
    const runner = new NodeCommandRunner({ spawn, spawnSync });
    process.exitCode = await runAppControlCli(args, { run: (request) => runner.run(request) });
    return;
  }
  if (command === "notifications") {
    const [action = "status", ...options] = args;
    const { configureApnsProvider, disableApnsProvider, apnsConfigurationStatus } = await import("../src/apnsProvider.js");
    if (action === "status") {
      const { createActivityStore } = await import("../src/activityStore.js");
      return console.log(JSON.stringify({ ...apnsConfigurationStatus(), delivery: createActivityStore().notificationDiagnostics() }));
    }
    if (action === "disable") return console.log(JSON.stringify(await disableApnsProvider()));
    if (action !== "configure") throw new Error("Use notifications status, configure, or disable.");
    const { values } = parseArgs({ args: options, options: {
      "key-file": { type: "string" }, "key-id": { type: "string" }, "team-id": { type: "string" }, topic: { type: "string" },
    } });
    const result = await configureApnsProvider({ keyPath: values["key-file"], keyId: values["key-id"], teamId: values["team-id"], topic: values.topic });
    console.log(JSON.stringify(result));
    return;
  }
  if (command === "live-status") return liveStatus(args);
  if (command === "app-context") {
    const { values } = parseArgs({ args, options: {
      project: { type: "string" }, workspace: { type: "string" }, scheme: { type: "string" },
      screenshot: { type: "boolean" }, elements: { type: "boolean" }, report: { type: "string" },
    } });
    const { readAppContext } = await import("../src/appContext.js");
    const result = await readAppContext({ project: values.project, workspace: values.workspace,
      scheme: values.scheme, screenshot: values.screenshot, elements: values.elements, report: values.report });
    console.log(JSON.stringify(result, null, 2));
    if (result.outcome !== "context-ready") process.exitCode = 1;
    return;
  }
  if (["xcode-build-start", "export-xcode-build", "qualify-xcode-build"].includes(command)) {
    const { values } = parseArgs({ args, options: { project: { type: "string" }, scheme: { type: "string" }, "build-id": { type: "string" }, output: { type: "string" }, "result-bundle": { type: "string" } } });
    const api = await import("../src/xcodeImport.js");
    const input = { ...values, buildID: values["build-id"], resultBundle: values["result-bundle"] };
    console.log(JSON.stringify(await (command === "xcode-build-start" ? api.startXcodeBuildWitness(input)
      : command === "export-xcode-build" ? api.exportXcodeBuild(input) : api.qualifyXcodeBuild(input)))); return;
  }
  if (command === "import-xcode-build") {
    const { values } = parseArgs({ args, options: { app: { type: "string" }, project: { type: "string" }, scheme: { type: "string" } } });
    const { importXcodeBuild } = await import("../src/xcodeImport.js");
    console.log(JSON.stringify(await importXcodeBuild(values))); return;
  }
  if (command === "integrate-xcode") {
    const { values } = parseArgs({ args, options: { project: { type: "string" }, scheme: { type: "string" }, remove: { type: "boolean" }, executable: { type: "string" } } });
    const { runCommandWithDeadline } = await import("../src/deviceInventory.js");
    const call = [fileURLToPath(new URL("../optional/xcode-import/scheme.py", import.meta.url)), "--project", values.project, "--scheme", values.scheme];
    if (values.remove) call.push("--remove");
    if (values.executable) call.push("--executable", values.executable);
    const result = await runCommandWithDeadline("python3", call, { timeoutMs: 15000 });
    console.log(result.stdout.trim()); if (result.code !== 0) process.exitCode = 1; return;
  }
  if (command === "build-delivery-status" || command === "deliver-build") {
    const { values } = parseArgs({ args, options: { "build-id": { type: "string" }, project: { type: "string" }, workspace: { type: "string" }, scheme: { type: "string" }, device: { type: "string" } } });
    const { deliverSavedBuild } = await import("../src/buildDelivery.js");
    console.log(JSON.stringify(await deliverSavedBuild({ buildID: values["build-id"], project: values.project, workspace: values.workspace, scheme: values.scheme, device: values.device, status: command === "build-delivery-status", showDevices: true })));
    return;
  }
  if (command === "request-install") {
    const { values } = parseArgs({ args, options: {
      "build-id": { type: "string" }, status: { type: "boolean" }, cancel: { type: "boolean" },
      project: { type: "string" }, workspace: { type: "string" }, scheme: { type: "string" },
    } });
    if (values.status && values.cancel) throw new Error("Choose status or cancel, not both.");
    const { requestAppInstall } = await import("../src/installRequest.js");
    const result = await requestAppInstall({ buildID: values["build-id"],
      operation: values.status ? "status" : values.cancel ? "cancel" : "enqueue",
      project: values.project, workspace: values.workspace, scheme: values.scheme });
    console.log(JSON.stringify(result, null, 2));
    if (result.outcome !== "install-request") process.exitCode = 1;
    return;
  }
  if (command === "app-tools") {
    const { values } = parseArgs({ args, options: {
      project: { type: "string" }, workspace: { type: "string" }, scheme: { type: "string" },
      appearance: { type: "string" }, "text-size": { type: "string" }, "layout-direction": { type: "string" }, "refresh-screen": { type: "boolean" },
      tap: { type: "string" }, "tap-label": { type: "string" }, "long-press": { type: "string" }, swipe: { type: "string" }, scroll: { type: "string" }, type: { type: "string" },
    } });
    const { performAppTool } = await import("../src/appContext.js");
    const result = await performAppTool({ project: values.project, workspace: values.workspace,
      scheme: values.scheme, appearance: values.appearance, textSize: values["text-size"],
      layoutDirection: values["layout-direction"], refresh: values["refresh-screen"],
      tap: values.tap, tapLabel: values["tap-label"], longPress: values["long-press"], swipe: values.swipe, scroll: values.scroll, type: values.type });
    console.log(JSON.stringify(result, null, 2));
    if (result.outcome !== "tool-completed") process.exitCode = 1;
    return;
  }
  if (command === "delivery-status") {
    const { values } = parseArgs({ args, options: { "app-id": { type: "string" }, project: { type: "string" }, workspace: { type: "string" }, scheme: { type: "string" } } });
    const { readDeliveryStatus } = await import("../src/deliveryStatus.js");
    const result = await readDeliveryStatus({ appID: values["app-id"], project: values.project, workspace: values.workspace, scheme: values.scheme });
    console.log(JSON.stringify(result));
    if (result.outcome !== "delivery-status") process.exitCode = 1;
    return;
  }
  if (command === "live-delivery-status") {
    const { values } = parseArgs({ args, options: { request: { type: "string" } } });
    if (!values.request) throw new Error("Pass the queued live request identity with --request.");
    const { liveDeliveryService } = await loadDeliveryService();
    console.log(JSON.stringify(liveDeliveryService().status(values.request)));
    return;
  }
  if (command === "live-delivery-cancel") {
    const { values } = parseArgs({ args, options: { request: { type: "string" } } });
    if (!values.request) throw new Error("Pass the queued live request identity with --request.");
    const { liveDeliveryService } = await loadDeliveryService();
    const record = await liveDeliveryService().queue.cancel(values.request);
    console.log(JSON.stringify({ schemaVersion: 1, outcome: "cancelled", requestId: record.requestId }));
    return;
  }
  if (command === "live-desired-revoke") {
    const { values } = parseArgs({ args, options: { project: { type: "string" }, workspace: { type: "string" }, scheme: { type: "string" } } });
    if ((!values.project && !values.workspace) || !values.scheme) throw new Error("Select the qualified Debug project or workspace and scheme to revoke restoration.");
    const { liveDeliveryService } = await loadDeliveryService();
    console.log(JSON.stringify(await liveDeliveryService().revokeDesired({ project: values.workspace || values.project, scheme: values.scheme })));
    return;
  }
  if (command === "engine-candidate") {
    const { values } = parseArgs({ args, options: { archive: { type: "string" }, version: { type: "string" }, sha256: { type: "string" }, "source-revision": { type: "string" } } });
    const { stageLocalEngineCandidate } = await import("../src/liveEngineCandidate.js");
    const result = await stageLocalEngineCandidate({ archivePath: values.archive, version: values.version, sha256: values.sha256, sourceRevision: values["source-revision"] });
    console.log(JSON.stringify({ ...result, installed: false, nextAction: "Run swift-sim setup to activate the explicitly staged local candidate." }));
    return;
  }
  if (command === "live-start") return liveStart(args);
  if (command === "classify-change") return classifyChange(args);
  if (command === "deliver-change") return deliverChangeCommand(args);
  if (command === "pair") return pair(args);

  if (command === "serve") return runHelper(["serve", ...args], { inherit: true });

  const helperCommands = new Set([
    "build-device",
    "resume-device-build",
    "list-apps",
    "prune-build-caches",
    "archive-app",
    "delete-app",
    "verify-device-build",
    "companion-link",
    "device-delivery-status",
    "device-delivery-stop",
    "serve-sim-info",
    "setup-status",
    "start-session",
    "stop-session",
  ]);
  if (helperCommands.has(command)) {
    if (command === "start-session") await ensureHelperRunning();
    return runHelper([command, ...args], { inherit: true });
  }

  throw new Error(`Unknown command: ${command}. Run swift-sim help.`);
}

async function pair(args) {
  await ensureHelperRunning();
  const { values } = parseArgs({
    args,
    options: {
      "remote-base-url": { type: "string" },
      rotate: { type: "boolean" },
      qr: { type: "boolean" },
      "ttl-minutes": { type: "string" },
    },
  });
  const setup = runHelperJSON(["setup-status"]);
  if (!setup) {
    throw new Error("Swift Sim could not inspect remote pairing readiness. Run swift-sim setup-status.");
  }
  if (!setup.ok) {
    throw new Error(setup.nextSteps?.[0] || "Remote pairing is not ready. Run swift-sim setup-status.");
  }

  const suggested = normalizeURL(setup.suggestedRemoteBaseUrl);
  const requested = normalizeURL(values["remote-base-url"] || suggested);
  if (!requested) {
    throw new Error("Swift Sim could not find the private Mac URL. Run swift-sim setup-status.");
  }
  if (suggested && requested !== suggested) {
    throw new Error(`The requested Mac URL does not match the active Tailscale backend. Use ${suggested}`);
  }

  const helperArgs = ["pair", "--remote-base-url", requested];
  if (setup.tailscale?.hostName) {
    helperArgs.push("--mac-name", setup.tailscale.hostName);
  }
  if (values.rotate) helperArgs.push("--rotate");
  if (values.qr) helperArgs.push("--qr");
  if (values["ttl-minutes"] !== undefined) helperArgs.push("--ttl-minutes", values["ttl-minutes"]);
  return runHelper(helperArgs, { inherit: true });
}

async function linkInventoryDevice(args) {
  const { values } = parseArgs({ args, options: { device: { type: "string" }, "remote-base-url": { type: "string" } } });
  if (!values.device) throw new Error("Pass --device with the iPhone's identifier from Xcode Device Hub.");
  const { httpsOrigin } = await import("../src/managedDeliveryProtocol.js");
  const baseURL = httpsOrigin(values["remote-base-url"] || runHelperJSON(["setup-status"])?.suggestedRemoteBaseUrl);
  if (!baseURL) throw new Error("Pass the HTTPS URL of the Mac already paired in Companion using --remote-base-url.");
  const { createPhase4ProductionStoreFactories } = await import("../src/persistence/phase4ProductionStores.js");
  const { DeviceInventoryAdapter } = await import("../src/deviceInventory.js");
  const pairing = createPhase4ProductionStoreFactories({ deviceMaintenance: false }).createPairingStore().load();
  if (!pairing?.token) throw new Error("Pair the Mac in Swift Sim first.");
  const selector = await new DeviceInventoryAdapter().selectInventoryDevice(values.device, pairing.token);
  if (!selector) throw new Error("Xcode could not uniquely match that paired iPhone. Check the exact identifier and connection.");
  const link = new URL("swift-sim://inventory-device");
  link.searchParams.set("base", baseURL);
  link.searchParams.set("device", selector);
  console.log(link.href);
}

function normalizeURL(value) {
  return String(value || "").replace(/\/+$/, "");
}

async function liveStatus(args) {
  const { values } = parseArgs({ args, options: liveOptions() });
  const { inspectLiveReload } = await loadLiveReload();
  console.log(JSON.stringify(await inspectLiveReload({
    project: values.project,
    host: values.host,
    scheme: values.scheme,
  }), null, 2));
}

async function liveStart(args) {
  const { values } = parseArgs({ args, options: liveOptions() });
  const { startLiveReload } = await loadLiveReload();
  const result = await startLiveReload({
    project: values.project,
    host: values.host,
    scheme: values.scheme,
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.started) process.exitCode = 1;
}

async function classifyChange(args) {
  const { values } = parseArgs({
    args,
    options: {
      before: { type: "string", multiple: true },
      after: { type: "string", multiple: true },
      "changes-manifest": { type: "string" },
    },
  });
  const { classifyEditSet, classifyLiveChange, classifyLiveChanges } = await loadLiveReload();
  if (values["changes-manifest"]) {
    console.log(JSON.stringify(classifyEditSet({
      files: readChangesManifest(values["changes-manifest"]),
    }), null, 2));
    return;
  }
  const beforePaths = values.before || [];
  const afterPaths = values.after || [];
  const result = beforePaths.length === 1 && afterPaths.length === 1
    ? classifyLiveChange({ beforePath: beforePaths[0], afterPath: afterPaths[0] })
    : classifyLiveChanges({ beforePaths, afterPaths });
  console.log(JSON.stringify(result, null, 2));
}

async function deliverChangeCommand(args) {
  const { values } = parseArgs({ args, options: {
    ...liveOptions(), workspace: { type: "string" },
    before: { type: "string", multiple: true }, after: { type: "string", multiple: true },
    "changes-manifest": { type: "string" }, configuration: { type: "string" },
    "remote-base-url": { type: "string" }, delivery: { type: "string" },
    "export-method": { type: "string" }, "ttl-minutes": { type: "string" },
    "build-setting": { type: "string", multiple: true },
    "allow-provisioning-updates": { type: "boolean" }, "replace-app-data": { type: "boolean" },
    "verbose-json": { type: "boolean" },
    "live-only": { type: "boolean" },
    install: { type: "string", default: "auto" }, device: { type: "string" },
  }});
  if (!["auto", "link"].includes(values.install)) throw new Error("Choose --install auto or link.");
  const [{ deliverChange }, { deliveryRuntimeHealth }] = await Promise.all([
    import("../src/changeDelivery.js"),
    loadHelperDeliveryReadiness(),
  ]);
  const files = values["changes-manifest"] ? readChangesManifest(values["changes-manifest"]) : deliveryFiles(values.before || [], values.after || []);
  const result = await deliverChange({
    files, project: values.project || "", workspace: values.workspace || "", host: values.host || "", scheme: values.scheme || "",
    build: {
      configuration: values.configuration || "Debug", "remote-base-url": values["remote-base-url"] || "",
      delivery: values.delivery || "", "export-method": values["export-method"] || "development",
      "ttl-minutes": values["ttl-minutes"], "build-setting": values["build-setting"] || [],
      "allow-provisioning-updates": Boolean(values["allow-provisioning-updates"]),
      "replace-app-data": Boolean(values["replace-app-data"]),
    },
    runtimeCheck: deliveryRuntimeHealth, buildDevice: async input => {
      const { managedDeliveryEnabled } = await import("../src/managedDeliveryClient.js");
      if (values.install === "auto" && !input.delivery && !input["remote-base-url"] && !managedDeliveryEnabled()) {
        const setup = runHelperJSON(["setup-status"]);
        if (setup?.ok && setup.tailscaleServe?.remoteBaseUrl) {
          input = { ...input, "remote-base-url": setup.tailscaleServe.remoteBaseUrl };
        }
      }
      let unchanged;
      if (values.install === "auto") {
        const { projectRootForDescriptor } = await import("../src/liveSessionDescriptor.js");
        const { snapshotBuildInputs } = await import("../src/buildInputSnapshot.js");
        unchanged = snapshotBuildInputs(projectRootForDescriptor(input.workspace || input.project));
      }
      const built = await runDeliveryDeviceBuild(input, { notifyInstall: values.install === "link" });
      try { unchanged?.(); }
      catch (error) {
        const { holdChangedBuild } = await import("../src/buildDelivery.js");
        await holdChangedBuild(built.id);
        throw error;
      }
      return built;
    },
    ...(values.install === "auto" ? { installBuild: async input => {
      const { deliverSavedBuild } = await import("../src/buildDelivery.js");
      return deliverSavedBuild({ ...input, device: values.device });
    }, installLinkReady: async id => (await import("../src/buildDelivery.js")).requestSavedBuildInstallAlert(id) } : {}),
    liveOnly: Boolean(values["live-only"]),
    verbose: Boolean(values["verbose-json"]),
  });
  console.log(values["verbose-json"] ? JSON.stringify(result, null, 2) : JSON.stringify(result));
  if (["failed", "needs-user-action"].includes(result.outcome)) process.exitCode = 1;
}

function deliveryFiles(beforePaths, afterPaths) {
  if (!afterPaths.length || beforePaths.length > afterPaths.length) throw new Error("Pass --after for each Swift file, with optional matching --before snapshots first.");
  return afterPaths.map((afterPath, index) => ({ path: afterPath, status: "modified", kind: "swift", ...(beforePaths[index] ? { beforePath: beforePaths[index] } : {}), afterPath }));
}


async function runDeliveryDeviceBuild(input, { notifyInstall = false } = {}) {
  const helperArgs = ["build-device"];
  const add = (flag, value) => { if (value !== undefined && value !== null && value !== "") helperArgs.push(flag, String(value)); };
  add("--project", input.project); add("--workspace", input.workspace); add("--scheme", input.scheme); add("--configuration", input.configuration);
  add("--remote-base-url", input["remote-base-url"]); add("--delivery", input.delivery); add("--export-method", input["export-method"]); add("--ttl-minutes", input["ttl-minutes"]);
  for (const setting of input["build-setting"] || []) add("--build-setting", setting);
  if (input["allow-provisioning-updates"]) helperArgs.push("--allow-provisioning-updates");
  if (input["replace-app-data"]) helperArgs.push("--replace-app-data");
  if (notifyInstall) helperArgs.push("--notify-install");
  else helperArgs.push("--defer-install-alert");
  const result = spawnSync(process.execPath, [helperEntryPath, ...helperArgs], { encoding: "utf8", env: process.env, maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) {
    const error = new Error(compactError(result) || "The signed Swift Sim build failed.");
    const { classifyBuildFailure } = await import("../src/buildFailure.js");
    error.code = classifyBuildFailure(error);
    throw error;
  }
  const parsed = parseJSONOutput(result.stdout);
  if (!parsed) throw new Error("The signed Swift Sim build did not return a readable result.");
  return parsed;
}

function parseJSONOutput(output) {
  const value = String(output || "").trim(); if (!value) return null;
  try { return JSON.parse(value); } catch {}
  const start = value.indexOf("{"); const end = value.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(value.slice(start, end + 1)); } catch { return null; }
}

function readChangesManifest(path) {
  const manifestPath = realpathSync(path);
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!Array.isArray(parsed?.files) || parsed.files.length === 0) {
    throw new Error("The changes manifest must contain a nonempty files array.");
  }
  return parsed.files;
}

function liveOptions() {
  return {
    project: { type: "string" },
    host: { type: "string" },
    scheme: { type: "string" },
  };
}

async function setup(args) {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: "boolean" },
      "skip-plugin": { type: "boolean" },
      "skip-agents": { type: "boolean" },
      "skip-service": { type: "boolean" },
      "delivery-enrollment-file": { type: "string" },
    },
  });

  const actions = [];
  if (values["delivery-enrollment-file"]) {
    const { importManagedDeliveryEnrollment } = await import("../src/managedDeliveryClient.js");
    const created = importManagedDeliveryEnrollment(values["delivery-enrollment-file"]);
    actions.push({ id: "managed-delivery", label: "Cloudflare install delivery", state: created ? "configured" : "unchanged",
      detail: "The managed delivery connection starts when this Mac publishes its next install link." });
  }
  if (!values["skip-service"]) {
    actions.push(await ensureHelperRunning());
  }
  if (!values["skip-plugin"] && !values["skip-agents"]) {
    actions.push(...installAgentIntegrations());
  }
  const { ensureLiveEngineInstalled, warmLiveClassifier } = await loadLiveReload();
  try { actions.push(await ensureLiveEngineInstalled()); }
  catch (error) { actions.push({ id: "live-engine", label: "Live patch engine", state: "needs-attention",
    code: error.code || "ENGINE_SETUP_FAILED", detail: "The matching hot-reload engine could not be installed. Existing engine files were preserved. Resolve this item before using remote hot reload." }); }
  actions.push(warmLiveClassifier());

  const report = await buildDoctorReport();
  const result = { ...report, actions };
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  printDoctorReport(result);
  console.log("");
  if (result.deviceInstalls.ready) {
    console.log("Swift Sim is ready. Ask your coding agent: Build this app to my iPhone with Swift Sim.");
  } else {
    console.log("Finish the item marked needs-attention, then run swift-sim doctor.");
  }
  if (!result.simulatorPreview.ready) {
    console.log("Remote Build Current Code and live Simulator preview are optional.");
    console.log("To enable them, ask your coding agent: Set up Swift Sim remote access and pair my iPhone.");
  } else {
    console.log("To pair the iPhone for remote builds and Simulator preview, ask your coding agent: Pair my iPhone with Swift Sim.");
  }
  console.log("For first-time pairing, install Tailscale on both devices and sign in to the same Tailnet.");
  console.log("Both devices need internet access, but they do not need the same Wi-Fi network or a USB cable.");
  console.log("After pairing, keep Tailscale connected and the Mac awake for remote builds and Simulator preview.");
  console.log("Connect a cable only if Xcode separately asks to trust or register the iPhone for its first signed device build.");
}

async function doctor(args) {
  const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
  const report = await buildDoctorReport({ includeStorage: true });
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printDoctorReport(report);
  }
}

async function update() {
  const brew = findCommand("brew");
  if (!brew) {
    throw new Error("Homebrew is required to update Swift Sim. Install Homebrew, then try again.");
  }
  const notInstalled = "This copy of Swift Sim wasn't installed with Homebrew, so swift-sim update can't update it. Reinstall with brew install miguelosaurus/tap/swift-sim (trust the formula first if Homebrew asks), or update it the same way you installed it.";
  const installed = runCapture(brew, ["list", "--formula", "swift-sim"], { allowFailure: true });
  if (installed.status !== 0) throw new Error(notInstalled);
  const upgrade = runCapture(brew, ["upgrade", "swift-sim"], { allowFailure: true });
  if (upgrade.status !== 0) {
    const output = `${upgrade.stderr}\n${upgrade.stdout}`;
    if (/refusing to load formula .* from untrusted tap/i.test(output)) {
      throw new Error("Run brew trust --formula miguelosaurus/tap/swift-sim once, then run swift-sim update again. Your existing version is still installed.");
    }
    if (/(?:miguelosaurus\/tap\/)?swift-sim not installed|no such keg/i.test(output)) throw new Error(notInstalled);
    throw new Error(compactError(upgrade) || "Homebrew could not update Swift Sim. Your existing version is still installed.");
  }
  const updatedCommand = findCommand("swift-sim");
  let actions;
  if (updatedCommand) {
    const refreshed = runCapture(updatedCommand, ["setup", "--skip-service", "--json"], { allowFailure: true });
    if (refreshed.status !== 0) {
      throw new Error(compactError(refreshed) || "Swift Sim updated, but its coding-agent integrations could not be refreshed.");
    }
    try {
      actions = JSON.parse(refreshed.stdout).actions || [];
    } catch {
      throw new Error("Swift Sim updated, but the refreshed setup report could not be read. Run swift-sim doctor.");
    }
  } else {
    actions = installAgentIntegrations();
  }
  for (const action of actions) {
    console.log(`[${action.state}] ${action.label}: ${action.detail}`);
  }
  const failed = actions.filter((action) => action.state === "needs-attention");
  if (failed.length > 0) {
    throw new Error("Swift Sim updated, but one or more coding-agent integrations could not be refreshed. Run swift-sim doctor.");
  }
  console.log("Swift Sim and detected agent integrations are up to date.");
}

async function buildDoctorReport({ includeStorage = false } = {}) {
  const codex = findCodexCommand();
  const claude = findClaudeCommand();
  const liveReloadModule = loadLiveReload();
  const [
    { inspectInstalledEngineForSetup },
    liveReload,
    { componentReadiness },
    storageProjection,
    xcode,
    identities,
    helper,
    setup,
    artifactAudit,
    pluginList,
    claudePluginList,
  ] = await Promise.all([
    liveReloadModule,
    liveReloadModule.then(({ inspectLiveReload }) => inspectLiveReload()),
    import("../src/componentCompatibility.js"),
    includeStorage ? import("../src/commands/deviceBuildArtifactDoctorProjection.js") : Promise.resolve(null),
    runCaptureAsync("xcodebuild", ["-version"], { allowFailure: true }),
    runCaptureAsync("security", ["find-identity", "-v", "-p", "codesigning"], { allowFailure: true }),
    helperHealth(),
    runHelperJSONAsync(["setup-status"]),
    includeStorage ? runHelperJSONAsync(["device-build-artifact-audit"]) : Promise.resolve(null),
    codex ? runCaptureAsync(codex, ["plugin", "list"], { allowFailure: true }) : Promise.resolve(emptyResult()),
    claude ? runCaptureAsync(claude, ["plugin", "list", "--json"], { allowFailure: true }) : Promise.resolve(emptyResult()),
  ]);
  const signingIdentityCount = Number(identities.stdout.match(/(\d+) valid identities found/)?.[1] || 0);
  const codexVersion = codexPluginVersion(pluginList.stdout);
  const codexReady = pluginList.status === 0
    && pluginList.stdout.includes(pluginName)
    && pluginList.stdout.includes("installed, enabled")
    && versionMatchesPackage(codexVersion);
  const cursorDetected = isCursorInstalled();
  const cursorReady = cursorDetected && installedCursorSkillVersion() === packageJSON.version;
  const claudeEntry = claudePluginEntry(claudePluginList.stdout);
  const claudeReady = claudePluginList.status === 0
    && outputContainsEnabledPlugin(claudePluginList.stdout)
    && versionMatchesPackage(claudeEntry?.version);
  const openCodeDetected = isOpenCodeInstalled();
  const openCodeReady = openCodeDetected && installedOpenCodeSkillVersion() === packageJSON.version;
  const agents = {
    codex: agentCheck(Boolean(codex), codexReady, codexReady
      ? `Swift Sim plugin ${packageJSON.version} is installed`
      : Boolean(codex) && pluginList.status !== 0
        ? "The Codex integration could not be checked. Check Codex, then run swift-sim doctor."
        : Boolean(codex) && codexVersion
        ? `Swift Sim plugin ${codexVersion} does not match ${packageJSON.version}; run swift-sim setup`
        : Boolean(codex) ? "Swift Sim plugin is not installed" : "Codex is not installed"),
    cursor: agentCheck(cursorDetected, cursorReady, cursorReady
      ? `Swift Sim skill ${packageJSON.version} is installed`
      : cursorDetected ? "Swift Sim skill is not installed" : "Cursor is not installed"),
    claude: agentCheck(Boolean(claude), claudeReady, claudeReady
      ? `Swift Sim plugin ${packageJSON.version} is installed`
      : Boolean(claude) && claudePluginList.status !== 0
        ? "The Claude Code integration could not be checked. Check Claude Code, then run swift-sim doctor."
        : Boolean(claude) && claudeEntry?.version
        ? `Swift Sim plugin ${claudeEntry.version} does not match ${packageJSON.version}; run swift-sim setup`
        : Boolean(claude) ? "Swift Sim plugin is not installed" : "Claude Code is not installed"),
    opencode: agentCheck(openCodeDetected, openCodeReady, openCodeReady
      ? `Swift Sim skill ${packageJSON.version} is installed`
      : openCodeDetected ? "Swift Sim skill is not installed" : "OpenCode is not installed"),
  };
  const readyAgentNames = Object.entries(agents).filter(([, value]) => value.ready).map(([name]) => displayAgentName(name));
  const agentIntegrationsReady = readyAgentNames.length > 0;
  const xcodeReady = xcode.status === 0;
  const components = componentReadiness({ engineManifest: inspectInstalledEngineForSetup(), helperHealth: helper,
    agentReady: agentIntegrationsReady, privateRouteReady: Boolean(liveReload.host) });

  return {
    version: packageJSON.version,
    components,
    deviceInstalls: {
      ready: xcodeReady && helper.ok && agentIntegrationsReady,
      xcode: check(xcodeReady, firstLine(xcode.stdout) || "Xcode is unavailable"),
      signing: check(signingIdentityCount > 0, signingIdentityCount > 0
        ? `${signingIdentityCount} local signing ${signingIdentityCount === 1 ? "identity" : "identities"} found`
        : "Xcode will request or create signing credentials during the first device build", true),
      helper: { ...check(helper.ok, helper.ok ? "Compatible Mac helper is running" : helper.message), ...(helper.diagnostic ? { diagnostic: helper.diagnostic } : {}) },
      agentIntegrations: check(agentIntegrationsReady, agentIntegrationsReady
        ? `Ready in ${readyAgentNames.join(", ")}`
        : "Install Codex, Cursor, Claude Code, or OpenCode, then rerun swift-sim setup"),
      agents,
      codexPlugin: check(codexReady, codexReady ? "Codex plugin is installed and enabled" : "Codex plugin is not installed"),
    },
    ...(includeStorage ? { storage: storageProjection.deviceBuildArtifactDoctorSection(artifactAudit) } : {}),
    remoteHotReload: {
      optional: true,
      readinessScope: "prerequisites",
      liveProofRequired: true,
      asyncDelivery: { helperReady: helper.queueReady === true, engineProtocol: Number(liveReload.engine.preparedDeliveryProtocol || 0), localCandidate: Boolean(liveReload.engine.localCandidate), physicalProofRequired: true },
      ready: components.ready,
      engine: check(components.engine.compatible, components.engine.compatible
        ? `Swift Sim live engine ${liveReload.engine.version} is installed`
        : components.engine.action),
      tailscale: check(Boolean(liveReload.host), liveReload.host
        ? `Private device route is available at ${liveReload.host}`
        : "Connect this Mac and the iPhone to Tailscale for remote hot reload"),
    },
    simulatorPreview: {
      optional: true,
      ready: Boolean(setup?.ok),
      tailscale: check(Boolean(setup?.tailscale?.online), setup?.tailscale?.online
        ? "Tailscale is connected"
        : "Tailscale is optional and only required for live Simulator preview"),
      privateServe: check(Boolean(setup?.tailscaleServe?.configured), setup?.tailscaleServe?.configured
        ? "Private Tailscale Serve route is configured"
        : "Run tailscale serve 47217 to enable live Simulator preview"),
    },
  };
}

function installAgentIntegrations() {
  return [installCodexPlugin(), installCursorSkill(), installClaudePlugin(), installOpenCodeSkill()];
}

async function ensureHelperRunning() {
  const wasHealthy = (await helperHealth()).ok;
  if (wasHealthy) return { id: "helper", state: "unchanged", detail: "Mac helper is already running" };

  const brew = findCommand("brew");
  if (brew && process.env.SWIFT_SIM_MARKETPLACE_ROOT) {
    const service = runCapture(brew, ["services", "start", "swift-sim"], { allowFailure: true });
    if (service.status === 0 && await waitForHelper()) {
      return { id: "helper", state: "configured", detail: "Mac helper starts automatically with Homebrew services" };
    }
  }

  const logDirectory = join(homedir(), ".swift-sim");
  mkdirSync(logDirectory, { recursive: true });
  const output = openSync(join(logDirectory, "helper.log"), "a");
  const child = spawn(process.execPath, [helperPath, "serve"], {
    detached: true,
    stdio: ["ignore", output, output],
    env: process.env,
  });
  child.unref();
  if (!await waitForHelper()) throw new Error(`Mac helper did not start. Check ${join(logDirectory, "helper.log")}.`);
  return { id: "helper", state: "started", detail: "Mac helper started for this user session" };
}

function installCodexPlugin() {
  const codex = findCodexCommand();
  if (!codex) {
    return agentAction("codex", "Codex", "not-detected", "Codex is not installed; skipped");
  }

  const marketplaceList = runCapture(codex, ["plugin", "marketplace", "list"], { allowFailure: true });
  const configuredRoot = marketplaceSourceRoot(marketplaceList.stdout, marketplaceName);
  const marketplaceChanged = configuredRoot && canonicalPath(configuredRoot) !== canonicalPath(marketplaceRoot);
  if (marketplaceChanged) {
    runCapture(codex, ["plugin", "remove", `${pluginName}@${marketplaceName}`], { allowFailure: true });
    runCapture(codex, ["plugin", "marketplace", "remove", marketplaceName], { allowFailure: true });
  }

  const addMarketplace = runCapture(codex, ["plugin", "marketplace", "add", marketplaceRoot], { allowFailure: true });
  if (addMarketplace.status !== 0) {
    runCapture(codex, ["plugin", "marketplace", "upgrade", marketplaceName], { allowFailure: true });
  }
  const install = runCapture(codex, ["plugin", "add", `${pluginName}@${marketplaceName}`], { allowFailure: true });
  if (install.status !== 0) {
    return {
      id: "codex",
      label: "Codex",
      state: "needs-attention",
      detail: compactError(install) || "Codex could not install the Swift Sim plugin",
    };
  }
  return {
    id: "codex",
    label: "Codex",
    state: "configured",
    detail: `Codex plugin ${packageJSON.version} installed from the Swift Sim package${marketplaceChanged ? "; stale marketplace path replaced" : ""}`,
  };
}

function installCursorSkill() {
  if (!isCursorInstalled()) {
    return agentAction("cursor", "Cursor", "not-detected", "Cursor is not installed; skipped");
  }
  if (!existsSync(packagedSkillDirectory)) {
    return agentAction("cursor", "Cursor", "needs-attention", "Packaged Swift Sim skill is missing");
  }

  const destination = cursorSkillDirectory();
  try {
    mkdirSync(dirname(destination), { recursive: true });
    rmSync(destination, { recursive: true, force: true });
    cpSync(packagedSkillDirectory, destination, { recursive: true });
    writeFileSync(join(destination, ".swift-sim-version"), `${packageJSON.version}\n`);
    return agentAction("cursor", "Cursor", "configured", `Swift Sim skill ${packageJSON.version} installed for Cursor`);
  } catch (error) {
    return agentAction("cursor", "Cursor", "needs-attention", error instanceof Error ? error.message : String(error));
  }
}

function installClaudePlugin() {
  const claude = findClaudeCommand();
  if (!claude) {
    return agentAction("claude", "Claude Code", "not-detected", "Claude Code is not installed; skipped");
  }

  const marketplaces = runCapture(claude, ["plugin", "marketplace", "list", "--json"], { allowFailure: true });
  const configuredRoot = claudeMarketplaceSource(marketplaces.stdout, marketplaceName);
  if (configuredRoot && canonicalPath(configuredRoot) !== canonicalPath(marketplaceRoot)) {
    runCapture(claude, ["plugin", "marketplace", "remove", marketplaceName, "--scope", "user"], { allowFailure: true });
  }

  const currentRoot = configuredRoot && canonicalPath(configuredRoot) === canonicalPath(marketplaceRoot);
  const marketplace = currentRoot
    ? runCapture(claude, ["plugin", "marketplace", "update", marketplaceName], { allowFailure: true })
    : runCapture(claude, ["plugin", "marketplace", "add", marketplaceRoot, "--scope", "user"], { allowFailure: true });
  if (marketplace.status !== 0) {
    return agentAction("claude", "Claude Code", "needs-attention", compactError(marketplace) || "Claude Code could not register the Swift Sim marketplace");
  }

  const installed = runCapture(claude, ["plugin", "list", "--json"], { allowFailure: true });
  const plugin = outputContainsPlugin(installed.stdout)
    ? runCapture(claude, ["plugin", "update", `${pluginName}@${marketplaceName}`, "--scope", "user"], { allowFailure: true })
    : runCapture(claude, ["plugin", "install", `${pluginName}@${marketplaceName}`, "--scope", "user"], { allowFailure: true });
  if (plugin.status !== 0) {
    return agentAction("claude", "Claude Code", "needs-attention", compactError(plugin) || "Claude Code could not install the Swift Sim plugin");
  }
  const enable = runCapture(claude, ["plugin", "enable", `${pluginName}@${marketplaceName}`, "--scope", "user"], { allowFailure: true });
  // Re-running setup finds the plugin enabled already; that is success.
  if (enable.status !== 0 && !/already enabled/i.test(compactError(enable) || "")) {
    return agentAction("claude", "Claude Code", "needs-attention", compactError(enable) || "Claude Code could not enable the Swift Sim plugin");
  }
  return agentAction("claude", "Claude Code", "configured", `Swift Sim plugin ${packageJSON.version} installed for Claude Code`);
}

function installOpenCodeSkill() {
  if (!isOpenCodeInstalled()) {
    return agentAction("opencode", "OpenCode", "not-detected", "OpenCode is not installed; skipped");
  }
  if (!existsSync(packagedSkillDirectory)) {
    return agentAction("opencode", "OpenCode", "needs-attention", "Packaged Swift Sim skill is missing");
  }

  const destination = openCodeSkillDirectory();
  try {
    mkdirSync(dirname(destination), { recursive: true });
    rmSync(destination, { recursive: true, force: true });
    cpSync(packagedSkillDirectory, destination, { recursive: true });
    writeFileSync(join(destination, ".swift-sim-version"), `${packageJSON.version}\n`);
    return agentAction("opencode", "OpenCode", "configured", `Swift Sim skill ${packageJSON.version} installed for OpenCode`);
  } catch (error) {
    return agentAction("opencode", "OpenCode", "needs-attention", error instanceof Error ? error.message : String(error));
  }
}

function agentAction(id, label, state, detail) {
  return { id, label, state, detail };
}

function cursorSkillDirectory() {
  if (process.env.SWIFT_SIM_CURSOR_SKILL_HOME) {
    return join(process.env.SWIFT_SIM_CURSOR_SKILL_HOME, skillName);
  }
  return join(homedir(), ".cursor", "skills", skillName);
}

function openCodeSkillDirectory() {
  const configRoot = process.env.SWIFT_SIM_OPENCODE_CONFIG_HOME
    || join(homedir(), ".config", "opencode");
  return join(configRoot, "skills", skillName);
}

function installedCursorSkillVersion() {
  try {
    return readFileSync(join(cursorSkillDirectory(), ".swift-sim-version"), "utf8").trim();
  } catch {
    return "";
  }
}

function installedOpenCodeSkillVersion() {
  try {
    return readFileSync(join(openCodeSkillDirectory(), ".swift-sim-version"), "utf8").trim();
  } catch {
    return "";
  }
}

function isCursorInstalled() {
  if (process.env.SWIFT_SIM_DISABLE_CURSOR === "1") return false;
  const explicit = process.env.SWIFT_SIM_CURSOR_COMMAND;
  if (explicit) return existsSync(explicit);
  return Boolean(findCommand("cursor") || findCommand("agent") || existsSync("/Applications/Cursor.app"));
}

function isOpenCodeInstalled() {
  if (process.env.SWIFT_SIM_DISABLE_OPENCODE === "1") return false;
  const explicit = process.env.SWIFT_SIM_OPENCODE_COMMAND;
  if (explicit) return existsSync(explicit);
  return Boolean(findCommand("opencode"));
}

function findClaudeCommand() {
  if (process.env.SWIFT_SIM_DISABLE_CLAUDE === "1") return "";
  const explicit = process.env.SWIFT_SIM_CLAUDE_COMMAND;
  if (explicit && existsSync(explicit)) return explicit;
  return findCommand("claude");
}

function outputContainsPlugin(output) {
  return Boolean(claudePluginEntry(output));
}

function outputContainsEnabledPlugin(output) {
  const entry = claudePluginEntry(output);
  if (!entry) return false;
  if (entry.enabled === false) return false;
  return String(entry.status || "").toLowerCase() !== "disabled";
}

function codexPluginVersion(output) {
  const line = String(output || "").split(/\r?\n/).find((value) => value.includes(pluginName));
  if (!line) return "";
  return line.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/)?.[1] || "";
}

function versionMatchesPackage(version) {
  return String(version || "").split("+")[0] === packageJSON.version;
}

function claudePluginEntry(output) {
  try {
    const parsed = JSON.parse(output);
    return findObject(parsed, (item) => {
      const identifier = String(item.id || item.name || item.plugin || "");
      const source = String(item.marketplace || item.source || "");
      return identifier.includes(pluginName) && (identifier.includes(marketplaceName) || source.includes(marketplaceName));
    });
  } catch {
    return null;
  }
}

function findObject(value, predicate) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const match = findObject(item, predicate);
      if (match) return match;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  if (predicate(value)) return value;
  for (const nested of Object.values(value)) {
    const match = findObject(nested, predicate);
    if (match) return match;
  }
  return null;
}

function claudeMarketplaceSource(output, name) {
  try {
    const parsed = JSON.parse(output);
    const entries = Array.isArray(parsed) ? parsed : parsed.marketplaces || [];
    const entry = entries.find((item) => item?.name === name);
    return entry?.path || entry?.source?.path || "";
  } catch {
    return "";
  }
}

function marketplaceSourceRoot(output, name) {
  for (const line of String(output || "").split(/\r?\n/)) {
    const match = line.trim().match(/^(\S+)\s+(.+)$/);
    if (match?.[1] === name) return match[2].trim();
  }
  return "";
}

function canonicalPath(path) {
  if (!path) return "";
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function printDoctorReport(report) {
  console.log(`Swift Sim ${report.version}`);
  console.log("");
  console.log("iPhone app installs (primary)");
  printCheck("Xcode", report.deviceInstalls.xcode);
  printCheck("Signing", report.deviceInstalls.signing);
  printCheck("Mac helper", report.deviceInstalls.helper);
  printCheck("Coding agent", report.deviceInstalls.agentIntegrations);
  for (const [name, agent] of Object.entries(report.deviceInstalls.agents || {})) {
    if (agent.detected) printCheck(`  ${displayAgentName(name)}`, agent);
  }
  console.log("");
  console.log("Remote iPhone hot reload (optional, Debug only)");
  printCheck("Patch engine", report.remoteHotReload.engine);
  printCheck("Private route", report.remoteHotReload.tailscale);
  console.log("");
  console.log("Live Simulator preview (optional)");
  printCheck("Tailscale", report.simulatorPreview.tailscale);
  printCheck("Private route", report.simulatorPreview.privateServe);
  if (report.storage?.artifacts) {
    console.log("");
    console.log("Local storage (read-only)");
    printCheck("Build artifacts", report.storage.artifacts);
  }
}

function displayAgentName(name) {
  if (name === "codex") return "Codex";
  if (name === "cursor") return "Cursor";
  if (name === "claude") return "Claude Code";
  if (name === "opencode") return "OpenCode";
  return name;
}

function printCheck(label, value) {
  const marker = value.ready ? "ready" : value.informational ? "info" : "needs-attention";
  console.log(`[${marker}] ${label}: ${value.detail}`);
}

function check(ready, detail, informational = false) {
  return { ready, informational, detail };
}

function agentCheck(detected, ready, detail) {
  return { detected, ready, informational: !detected, detail };
}

async function helperHealth() {
  const { deliveryRuntimeHealth } = await loadHelperDeliveryReadiness();
  return deliveryRuntimeHealth();
}

async function waitForHelper() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if ((await helperHealth()).ok) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

function runHelperJSON(args) {
  const result = runCapture(process.execPath, [helperPath, ...args], { allowFailure: true });
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

async function runHelperJSONAsync(args) {
  const result = await runCaptureAsync(process.execPath, [helperPath, ...args], { allowFailure: true });
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function runCaptureAsync(command, args, { allowFailure = false } = {}) {
  const maxBytes = 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    const stdout = [];
    const stderr = [];
    let outBytes = 0;
    let errBytes = 0;
    let overflowed = false;
    child.stdout?.on("data", (chunk) => {
      outBytes += chunk.length;
      if (outBytes <= maxBytes) stdout.push(chunk);
      else { overflowed = true; child.kill("SIGTERM"); }
    });
    child.stderr?.on("data", (chunk) => {
      errBytes += chunk.length;
      if (errBytes <= maxBytes) stderr.push(chunk);
      else { overflowed = true; child.kill("SIGTERM"); }
    });
    const finish = (status) => {
      const normalized = {
        status: overflowed ? 1 : (status ?? 1),
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      };
      if (!allowFailure && normalized.status !== 0) {
        reject(new Error(compactError(normalized) || `${command} failed.`));
      } else {
        resolve(normalized);
      }
    };
    child.on("error", () => finish(1));
    child.on("close", (code) => finish(code));
  });
}

function runHelper(args, { inherit = false } = {}) {
  // Use the same entrypoint as deliver-change for build completion and recovery.
  const entry = ["build-device", "resume-device-build"].includes(args[0]) ? helperEntryPath : helperPath;
  const result = spawnSync(process.execPath, [entry, ...args], {
    encoding: "utf8",
    stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  if (result.status !== 0) process.exitCode = result.status || 1;
  return result;
}

function runCapture(command, args, { allowFailure = false } = {}) {
  // Plugin catalogs can exceed Node's 1 MiB default. Bound this explicit
  // setup/diagnostic capture without affecting the warm delivery path.
  const result = spawnSync(command, args, { encoding: "utf8", env: process.env, maxBuffer: 4 * 1024 * 1024 });
  const normalized = {
    status: result.status ?? 1,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  };
  if (!allowFailure && normalized.status !== 0) {
    throw new Error(compactError(normalized) || `${command} failed.`);
  }
  return normalized;
}

function findCodexCommand() {
  if (process.env.SWIFT_SIM_DISABLE_CODEX === "1") return "";
  const explicit = process.env.SWIFT_SIM_CODEX_COMMAND;
  if (explicit && existsSync(explicit)) return explicit;
  const shellCommand = findCommand("codex");
  if (shellCommand) {
    const probe = runCapture(shellCommand, ["--version"], { allowFailure: true });
    if (probe.status === 0) return shellCommand;
  }
  const appCommand = "/Applications/Codex.app/Contents/Resources/codex";
  return existsSync(appCommand) ? appCommand : "";
}

function findCommand(name) {
  if (!name || name.includes("/")) return "";
  for (const dir of String(process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return "";
}

function compactError(result) {
  return String(result.stderr || result.stdout || "").trim().split(/\r?\n/).slice(-2).join(" ");
}

function firstLine(value) {
  return String(value || "").trim().split(/\r?\n/)[0] || "";
}

function emptyResult() {
  return { status: 1, stdout: "", stderr: "" };
}

function printHelp() {
  console.log(`Swift Sim ${packageJSON.version}

Setup & Connection:
  swift-sim setup                  Configure the Mac helper, live engine, and coding agents
  swift-sim doctor [--json]        Check readiness across device builds, hot reload, and Simulator
  swift-sim update                 Update the Homebrew package and agent integrations
  swift-sim pair [--qr]            Pair your iPhone with this Mac (link or 5-minute QR code)
  swift-sim link-inventory-device --device <id>  Choose the iPhone used for install checks
  swift-sim notifications ...      Configure, inspect, or disable optional Apple push alerts
  swift-sim serve                  Run the localhost Mac helper in the foreground
Delivering Changes & Builds:
  swift-sim deliver-change ...     Deliver completed edits automatically (--after <file>, optional --before, --install auto|link)
  swift-sim build-device ...       Compile and sign an iPhone .ipa (--notify-install, --delivery, --remote-base-url)
  swift-sim deliver-build ...      Install or queue an existing saved build (--build-id)
  swift-sim resume-device-build    Finish compiler registration on a preserved Debug build (--build-id)
  swift-sim request-install ...    Queue, check (--status), or cancel (--cancel) a foreground iOS install prompt
  swift-sim verify-device-build    Check whether a build is installed on a reachable iPhone
Status, Recovery & Live Engine:
  swift-sim delivery-status        Read shared per-app delivery status (read-only)
  swift-sim build-delivery-status  Read status for a signed-build delivery (read-only)
  swift-sim live-delivery-status   Read status for a live edit (--request <id>)
  swift-sim live-delivery-cancel   Cancel a queued live edit before apply (--request <id>)
  swift-sim recover-delivery       Recover a blocked delivery or stopped helper/engine safely
  swift-sim live-status ...        Inspect Debug hot-reload readiness for a project
  swift-sim live-start ...         Start the Debug-only live patch engine
  swift-sim classify-change ...    Check whether a Swift edit can hot reload
  swift-sim live-desired-revoke    Revoke automatic relaunch restoration for a Debug app
Debug Inspection & Testing:
  swift-sim app-context ...        Read Debug runtime status, --elements, --screenshot, or --report latest
  swift-sim app-tools ...          Set Debug overrides, --refresh-screen, or --tap/--tap-label/--long-press/--scroll/--swipe/--type
  swift-sim app-control ...        Opt-in, time-limited full-UI testing on iPhone (swift-sim app-control help)
  swift-sim start-session ...      Open an optional live Mac Simulator preview
App Library & Xcode History:
  swift-sim list-apps [--archived] List managed apps and build history
  swift-sim archive-app ...        Archive or restore an app in your library
  swift-sim delete-app ...         Delete local build history and artifacts for an app
  swift-sim prune-build-caches     Preview obsolete compiler caches (--apply to reclaim space)
  swift-sim integrate-xcode ...    Add or remove (--remove) the Xcode Debug build-history hook
  swift-sim import-xcode-build ... Record a signed Xcode Debug .app without copying artifacts
  swift-sim export-xcode-build ... Export a recorded app to a local .ipa
  swift-sim qualify-xcode-build    Experimental: qualify an .xcresult bundle for live hot reload
Lanes: Signed installs work without Tailscale. Hot reload is Debug-only over Tailscale; Simulator previews and App Testing are opt-in.`);
}
