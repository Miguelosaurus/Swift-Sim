#!/usr/bin/env node
import "../src/commandDeadlinePreload.js";
import "../src/atomicLockRemovalPreload.js";
import "../src/lockOwnershipPreload.js";
import "../src/ownedWorkerPreload.js";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  installCompatibleHelperHealthFetchBoundary,
  reconcileHelperRuntime,
  repairHelperRuntime,
  rememberHelperStateForUpdate,
} from "../src/cliRuntimeBoundary.js";
import { installArtifactCleanupBoundary } from "../src/artifactCleanupBoundaryPreload.js";
import { installLiveEngineOwnershipBoundary } from "../src/liveEngineOwnershipPreload.js";
import { installSwiftSimChildRuntimeBoundary } from "../src/swiftSimChildRuntimeBoundary.js";

installArtifactCleanupBoundary();
installLiveEngineOwnershipBoundary();
installSwiftSimChildRuntimeBoundary();

const preferencesPath = join(homedir(), ".swift-sim", "preferences.json");
const args = process.argv.slice(2);
const command = args[0] || "help";

if (command === "ci-policy") {
  const { readBuildValidationPreferences } = await import("../src/buildValidation.js");
  const preferences = readBuildValidationPreferences();
  const payload = {
    mode: preferences.buildValidationMode,
    runBeforeEveryBuild: preferences.buildValidationMode === "always",
    command: preferences.buildValidationCommand || "",
    workingDirectory: preferences.buildValidationWorkingDirectory || "",
    timeoutSeconds: preferences.buildValidationTimeoutSeconds,
  };
  if (args.includes("--json")) console.log(JSON.stringify(payload, null, 2));
  else if (payload.runBeforeEveryBuild) {
    console.log(`Run before every device build: ${payload.command}`);
    console.log(payload.workingDirectory
      ? `Validation working directory: ${payload.workingDirectory}`
      : "Validation working directory: inferred from --project or --workspace");
    console.log(`Validation timeout: ${payload.timeoutSeconds} seconds`);
  } else {
    console.log("Run project checks only when the user explicitly requests them.");
  }
  process.exit(0);
}

if (command === "setup" && !args.includes("--json") && input.isTTY && output.isTTY) {
  await configureBuildValidation();
}

if (command === "update") {
  await rememberHelperStateForUpdate();
} else if (command === "setup") {
  const wasRunningBeforeUpdate = process.env.SWIFT_SIM_HELPER_WAS_RUNNING === "1";
  const skipService = args.includes("--skip-service");
  if (!skipService || wasRunningBeforeUpdate) {
    await reconcileHelperRuntime({ startIfStopped: true });
  }
  delete process.env.SWIFT_SIM_HELPER_WAS_RUNNING;
} else if (["pair", "start-session"].includes(command)) {
  await reconcileHelperRuntime({ startIfStopped: true });
}

if (command === "recover-delivery") {
  const { parseArgs } = await import("node:util");
  const { values } = parseArgs({ args: args.slice(1), options: { request: { type: "string" }, project: { type: "string" }, workspace: { type: "string" }, scheme: { type: "string" } } });
  const { recoverDelivery } = await import("../src/deliveryRecovery.js");
  const { createDeliveryRecoveryPorts } = await import("../src/deliveryRecoveryRuntime.js");
  const ports = createDeliveryRecoveryPorts({ repairHelper: repairHelperRuntime });
  console.log(JSON.stringify(await recoverDelivery({ requestId: values.request, project: values.project, workspace: values.workspace, scheme: values.scheme }, ports)));
} else {
  installCompatibleHelperHealthFetchBoundary();
  await import("./swift-sim.js");
}

async function configureBuildValidation() {
  const { readBuildValidationPreferences } = await import("../src/buildValidation.js");
  let current;
  try {
    current = readBuildValidationPreferences();
  } catch (error) {
    console.warn(error instanceof Error ? error.message : String(error));
    current = {
      buildValidationMode: "explicit",
      buildValidationCommand: "",
      buildValidationWorkingDirectory: "",
      buildValidationTimeoutSeconds: 900,
    };
  }
  const rl = createInterface({ input, output });
  try {
    const answer = (await rl.question(
      "Run project CI/checks before every Swift Sim build link? [y/N] "
    )).trim().toLowerCase();
    current.buildValidationMode = ["y", "yes"].includes(answer) ? "always" : "explicit";
    if (current.buildValidationMode === "always") {
      const configured = (await rl.question(
        `Validation command [${current.buildValidationCommand || "npm run check"}]: `
      )).trim();
      current.buildValidationCommand = configured || current.buildValidationCommand || "npm run check";
      const workingDirectory = (await rl.question(
        "Validation repository root [infer from project/workspace]: "
      )).trim();
      if (workingDirectory) current.buildValidationWorkingDirectory = resolve(process.cwd(), workingDirectory);
      else delete current.buildValidationWorkingDirectory;
      const timeoutAnswer = (await rl.question(
        `Validation timeout in seconds [${current.buildValidationTimeoutSeconds || 900}]: `
      )).trim();
      const parsedTimeout = Number(timeoutAnswer || current.buildValidationTimeoutSeconds || 900);
      current.buildValidationTimeoutSeconds = Number.isFinite(parsedTimeout)
        ? Math.max(1, Math.min(3600, Math.floor(parsedTimeout)))
        : 900;
    } else {
      delete current.buildValidationCommand;
      delete current.buildValidationWorkingDirectory;
      delete current.buildValidationTimeoutSeconds;
    }
    writePreferences(current);
    console.log(current.buildValidationMode === "always"
      ? `Swift Sim will run '${current.buildValidationCommand}' before every device build with a ${current.buildValidationTimeoutSeconds}-second timeout.`
      : "Swift Sim will run project checks only when you explicitly ask.");
  } finally {
    rl.close();
  }
}

function writePreferences(preferences) {
  mkdirSync(dirname(preferencesPath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${preferencesPath}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, JSON.stringify(preferences, null, 2), { mode: 0o600 });
  renameSync(temporaryPath, preferencesPath);
}
