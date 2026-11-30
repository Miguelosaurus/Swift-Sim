import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NodeArtifactStore } from "../mac-helper/src/infrastructure/nodeArtifactStore.js";
import { frameTimingSummary, recordAppControlFrames } from "../mac-helper/optional/app-control/frameTiming.js";

function rows() {
  const samples = [[5000, 16667, 16667]];
  let time = 5000;
  for (let index = 0; time < 1000000; index++) {
    const budget = index < 6 ? 8333 : 16667;
    const interval = index === 11 ? 50001 : budget;
    time += interval;
    samples.push([time, interval, budget]);
  }
  return samples;
}

test("frame timing retains every callback and distinguishes refresh changes from a hitch", () => {
  const data = rows();
  const result = frameTimingSummary(data, 1);
  assert.equal(result.firstCallbackAfterInputUs, 5000);
  assert.equal(result.callbackCount, data.length);
  assert.equal(result.frames.length, data.length);
  assert.equal(result.hitchCount, 1);
  assert.equal(result.estimatedMissedCallbacks, 2);
  assert.equal(result.worstFrames[0].intervalUs, 50001);
  assert.equal(frameTimingSummary(data.slice(0, -1), 1), null);
  assert.equal(frameTimingSummary([data[0], data.at(-1)], 1), null);
});

test("record warms on the approved phone before the one scroll and writes a private result", async () => {
  const root = mkdtempSync(join(tmpdir(), "swift-sim-frame-test-"));
  const store = new NodeArtifactStore();
  const readArtifact = () => Buffer.from(store.readSync(store.resolveContained(root, "trace.json"))).toString("utf8");
  const path = join(root, "trace.json");
  const args = ["--session", "selected", "--observation", "fresh", "--direction", "down", "--trigger", "next-input",
    "--duration", "1", "--output", path, "--frame-times"];
  const calls = [];
  const scope = { outcome: "record-scope", app: "dev.fixture.app", request: "approved", peer: "100.64.0.2", expiresAt: 1000 };
  let id;
  let revoked = false;
  const hooks = {
    worker: async ([command, ...rest]) => {
      calls.push(command);
      if (command === "record-scope") return { ...scope, request: revoked && calls.includes("scroll") ? "other" : scope.request };
      assert.deepEqual(rest, ["--session", "selected", "--observation", "fresh", "--direction", "down"]);
      return { outcome: "input-sent", observation: "next" };
    },
    channel: async ({ peer, app }) => {
      assert.equal(peer, scope.peer);
      assert.equal(app, scope.app);
      return async (tool, value) => {
        calls.push(tool);
        if (tool === "frame-timing-arm") {
          id = value.split(":")[0];
          return { trace_id: id, state: "warming" };
        }
        assert.equal(value, id);
        return calls.includes("scroll") ? { trace_id: id, state: "complete", samples: rows() } : { trace_id: id, state: "armed" };
      };
    },
    now: () => 0, wait: async () => {},
  };
  try {
    const result = await recordAppControlFrames(args, hooks);
    assert.equal(result.outcome, "recorded");
    assert.equal(result.observation, "next");
    assert.deepEqual(calls, ["record-scope", "frame-timing-arm", "frame-timing-read", "scroll", "frame-timing-read", "record-scope"]);
    assert.equal(JSON.parse(readArtifact()).timing.frames.length, rows().length);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal((await recordAppControlFrames(args, hooks)).code, "APP_CONTROL_FRAME_TIMING_OUTPUT");
    assert.equal(calls.filter((command) => command === "scroll").length, 1);

    rmSync(path);
    calls.length = 0;
    revoked = true;
    assert.equal((await recordAppControlFrames(args, hooks)).code, "APP_CONTROL_FRAME_TIMING_LEASE");
    assert.throws(() => statSync(path), { code: "ENOENT" });
    writeFileSync(path, "untouched");
    assert.equal((await recordAppControlFrames(args, hooks)).code, "APP_CONTROL_FRAME_TIMING_OUTPUT");
    assert.equal(readArtifact(), "untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
