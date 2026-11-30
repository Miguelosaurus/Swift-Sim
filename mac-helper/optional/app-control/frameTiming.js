import { randomUUID } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { NodeAtomicFileStore } from "../../src/infrastructure/nodeAtomicFileStore.js";
import { openFrameTimingChannel } from "../../src/appContext.js";

const guidance = {
  OPTIONS: "Use record --session <id> --observation <id> --direction <direction> --trigger next-input --duration <1–8> --output <absolute-path> --frame-times.",
  UPDATE: "Pair the matching foreground Debug app over its direct Tailnet connection with a frame-timing-capable SDK and engine.",
  LEASE: "Frame timing needs an active approval for this exact app and enough time left on its lease.",
  NO_INPUT: "The app did not observe a touch in time. Inspect it before deciding whether to repeat the scroll.",
  INTERRUPTED: "The app changed, the trace was interrupted, or its timing was incomplete. No artifact was published.",
  OUTPUT: "Choose a new local output path in an existing directory. No existing file was replaced.",
};

function failure(code) {
  return { schemaVersion: 1, outcome: "needs-user-action", code: "APP_CONTROL_FRAME_TIMING_" + code, guidance: guidance[code] };
}

export function frameTimingSummary(rows, duration) {
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > 1024) return null;
  let previousOffset = -1;
  let previousBudget = 0;
  let hitchCount = 0;
  let excess = 0;
  let estimatedMissedCallbacks = 0;
  const frames = [];
  const durationUs = duration * 1e6;
  for (const [index, row] of rows.entries()) {
    if (!Array.isArray(row) || row.length !== 3 || !row.every(Number.isSafeInteger)) return null;
    const [offsetUs, intervalUs, budgetUs] = row;
    if (offsetUs <= previousOffset || offsetUs > durationUs + 2e6
      || intervalUs <= 0 || intervalUs > durationUs + 2e6 || budgetUs < 1000 || budgetUs > 100_000
      || (index > 0 && Math.abs(offsetUs - previousOffset - intervalUs) > 2)
      || (index + 1 < rows.length && offsetUs >= durationUs)) return null;
    // Ignore refresh-rate switches between adjacent callbacks. The interval
    // crossing input counts only the time since that input.
    const expectedUs = Math.max(previousBudget, budgetUs);
    const measuredUs = index === 0 ? Math.min(offsetUs, intervalUs) : intervalUs;
    const lateUs = measuredUs > expectedUs * 1.5 ? measuredUs - expectedUs : 0;
    if (lateUs) {
      hitchCount += 1;
      excess += lateUs;
      estimatedMissedCallbacks += Math.floor(measuredUs / expectedUs + 0.5) - 1;
    }
    frames.push({ offsetUs, intervalUs, expectedUs, lateUs });
    previousOffset = offsetUs;
    previousBudget = budgetUs;
  }
  if (previousOffset < durationUs) return null;
  return { source: "app-display-link", measurement: "main-run-loop-callbacks", durationUs,
    firstCallbackAfterInputUs: frames[0].offsetUs, callbackCount: frames.length, hitchCount,
    hitchTimePerSecondMs: (excess / previousOffset) * 1000, estimatedMissedCallbacks,
    worstFrames: [...frames].sort((a, b) => b.lateUs - a.lateUs || b.intervalUs - a.intervalUs).slice(0, 5),
    frames };
}

export async function recordAppControlFrames(args, { worker, channel = openFrameTimingChannel,
  wait = setTimeout, now = Date.now, save = (path, result) => new NodeAtomicFileStore().writeJSONSync(path, result,
    { mode: 0o600, createParentMode: 0o700, replace: false, syncDirectory: true }),
} = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      session: { type: "string" }, observation: { type: "string" }, direction: { type: "string" },
      trigger: { type: "string" }, duration: { type: "string" }, output: { type: "string" },
      "frame-times": { type: "boolean" }, project: { type: "string" }, workspace: { type: "string" }, scheme: { type: "string" },
    } }));
  } catch { return failure("OPTIONS"); }
  if (!values.session || !values.observation || !["up", "down", "left", "right"].includes(values.direction)
    || values.trigger !== "next-input" || !/^[1-8]$/.test(values.duration ?? "") || !values["frame-times"]
    || !values.output || !isAbsolute(values.output) || (values.project && values.workspace)) return failure("OPTIONS");
  try {
    if (!statSync(dirname(values.output)).isDirectory()) return failure("OUTPUT");
    try { lstatSync(values.output); return failure("OUTPUT"); }
    catch (error) { if (error.code !== "ENOENT") return failure("OUTPUT"); }
  } catch { return failure("OUTPUT"); }
  const duration = Number(values.duration);
  const scopeArgs = ["record-scope", "--session", values.session];
  const scope = await worker(scopeArgs);
  if (scope.outcome !== "record-scope") return scope;
  if (scope.expiresAt * 1000 - now() < (duration + 16) * 1000) return failure("LEASE");

  let request;
  try { request = await channel({ ...values, app: scope.app, peer: scope.peer }); }
  catch { return failure("UPDATE"); }

  const id = randomUUID();
  let result;
  try {
    result = await request("frame-timing-arm", `${id}:${duration}`);
    if (result?.trace_id !== id || result.state !== "warming") return failure("INTERRUPTED");
    for (let attempt = 0; result.state === "warming" && attempt < 4; attempt++) {
      await wait(40);
      result = await request("frame-timing-read", id);
      if (result?.trace_id !== id) return failure("INTERRUPTED");
    }
    if (result.state !== "armed") return failure("INTERRUPTED");
  } catch { return failure("INTERRUPTED"); }

  const started = now();
  const input = await worker(["scroll", "--session", values.session, "--observation", values.observation, "--direction", values.direction]);
  if (input.outcome !== "input-sent") return input;
  try {
    // No status polling during the measured scroll; don't add main-thread work.
    await wait(Math.max(0, started + (duration + 6) * 1000 - now()));
    result = await request("frame-timing-read", id);
  } catch { return failure("INTERRUPTED"); }
  if (result?.trace_id !== id) return failure("INTERRUPTED");
  if (result.state === "no-input") return failure("NO_INPUT");
  const timing = result.state === "complete" && frameTimingSummary(result.samples, duration);
  if (!timing) return failure("INTERRUPTED");
  const verified = await worker(scopeArgs);
  if (verified.outcome !== "record-scope" || verified.request !== scope.request || verified.peer !== scope.peer || verified.app !== scope.app) return failure("LEASE");
  try { await save(values.output, { schemaVersion: 1, app: scope.app, timing }); }
  catch { return failure("OUTPUT"); }
  const { frames, ...summary } = timing;
  return { schemaVersion: 1, outcome: "recorded", app: scope.app, path: values.output, timing: summary,
    observation: input.observation };
}
