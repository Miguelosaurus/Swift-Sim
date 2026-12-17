import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HELP = `Optional iPhone app testing (separate signed iCTRL 1.98.16 runner).

swift-sim app-control pair --host <phone-tailnet-ip>
swift-sim app-control configure --host <ip> --key-file <private-store> --device-id <id> [--record <entry>]
swift-sim app-control setup --device <paired-device> --team-id <development-team> [--profile <file>] [--bundle-id <existing-runner-id>]
swift-sim app-control status
swift-sim app-control check
swift-sim app-control request --app <bundle-id> [--queue]
swift-sim app-control status --request <request-id>
swift-sim app-control open --app <bundle-id> --request <request-id> [--minutes <1-60>]
swift-sim app-control cancel-request --request <request-id>
swift-sim app-control open --app <bundle-id> [--minutes <1-60>]
swift-sim app-control open --app <bundle-id> --session <id>
swift-sim app-control screen --session <id> [--filter <text>]
swift-sim app-control tap --session <id> --text <label> [--type <element-type>]
swift-sim app-control tap --session <id> --observation <id> --x <points> --y <points>
swift-sim app-control type --session <id> --observation <id> --text <text> [--clear] [--submit]
swift-sim app-control scroll --session <id> --observation <id> --direction down|up|left|right
swift-sim app-control record --session <id> --observation <id> --direction <direction> --trigger next-input --duration <1–8> --output <absolute-path> --frame-times
swift-sim app-control screenshot --session <id>
swift-sim app-control close --session <id> [--keep-runner]

Open App Testing in Swift Sim to begin (swift-sim://app-testing).
Choose 5, 10, 30 or 60 minutes on the phone. Approval and reconnects do not renew it.
Check authenticates readiness without opening an app, reading its UI or authorizing input.
A queued request still needs owner approval once the active test stops.
Open and input results include settling.status: settled, unconfirmed or unavailable.
Unconfirmed settling calls for another observation, never an automatic input retry.
A developer image must be available;
silent remote launch and post-reboot cellular preparation are not promised.
Only test while the user has made the phone available. Always close the session.
Installation is explicit. Frame timing is opt-in and local. No daemon or cloud service.
`;

export async function runAppControlCli(
  args,
  {
    run,
    write = (line) => console.log(line),
    stateRoot = join(homedir(), ".swift-sim", "app-control"),
    internalWorker = false,
  } = {},
) {
  if (!args.length || ["help", "--help", "-h"].includes(args[0])) {
    write(HELP);
    return 0;
  }
  if (!internalWorker && args[0] === "record") {
    const { recordAppControlFrames } = await import("../optional/app-control/frameTiming.js");
    const result = await recordAppControlFrames(args.slice(1), {
      worker: async (workerArgs) => {
        let response;
        await runAppControlCli(workerArgs, { run, stateRoot, internalWorker: true, write: (line) => { response = JSON.parse(line); } });
        return response;
      },
    });
    write(JSON.stringify(result));
    return result.outcome === "recorded" ? 0 : 1;
  }
  if (!internalWorker && args[0] === "record-scope") {
    write(JSON.stringify({ schemaVersion: 1, outcome: "needs-user-action", code: "APP_CONTROL_INVALID_OPTIONS",
      guidance: "Use app-control record to measure an approved test." }));
    return 1;
  }
  const worker = join(
    dirname(fileURLToPath(import.meta.url)),
    `../optional/app-control/${args[0] === "setup" ? "setup.py" : "control.py"}`,
  );
  const requestCommand =
    !internalWorker &&
    (["request", "cancel-request"].includes(args[0]) ||
      (["status", "open"].includes(args[0]) && args.includes("--request")));
  const result = await run({
    executable: requestCommand ? process.execPath : "/usr/bin/env",
    args: requestCommand
      ? [
          join(dirname(fileURLToPath(import.meta.url)), "../bin/swift-sim-helper-entry.js"),
          "app-testing-command",
          ...args,
        ]
      : args[0] === "setup"
        ? ["python3", "-I", "-B", worker]
        : ["python3", "-I", "-B", "-S", worker],
    input: JSON.stringify({ args, stateRoot }),
    environment: {
      inherit: ["PATH", "HOME", "TMPDIR", "SYSTEMROOT"],
      overrides: {},
      unset: [],
    },
    policy: {
      timeoutMs: args[0] === "setup" ? 420_000 : args[0] === "pair" ? 100_000 : 65_000,
      outputLimitBytes: 256 * 1024,
      processGroup: "new",
      acceptedExitCodes: [0, 1, 2],
    },
  });
  let value;
  try {
    value = JSON.parse(result.stdout);
  } catch {}
  if (!value || value.schemaVersion !== 1 || typeof value.outcome !== "string") {
    write(
      JSON.stringify({
        schemaVersion: 1,
        outcome: "needs-user-action",
        code: "APP_CONTROL_WORKER_UNAVAILABLE",
        guidance: result.timedOut
          ? "The testing command timed out. Inspect the app before retrying any input."
          : requestCommand
            ? "The testing request could not be verified. Check the installed Swift Sim helper before retrying."
            : "App testing needs Python 3.9 or later. Normal Swift Sim delivery is unaffected.",
      }),
    );
    return 1;
  }
  write(JSON.stringify(value));
  return result.code === 0 && value.outcome !== "needs-user-action" ? 0 : 1;
}
