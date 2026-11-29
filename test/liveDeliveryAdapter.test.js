import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLiveDeliveryAdapter } from "../mac-helper/src/liveDeliveryAdapter.js";
import { NodeAtomicFileStore } from "../mac-helper/src/infrastructure/nodeAtomicFileStore.js";
import { replacementCoverageDigest } from "../mac-helper/src/replacementProof.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const identity = {
  bundle_id: "com.example.fixture", bundle_version: "1.0", build_number: "1",
  executable_uuid: "11111111-1111-1111-1111-111111111111",
  debug_dylib_uuid: "22222222-2222-2222-2222-222222222222",
  process_nonce: "fixture-process-one", connection_nonce: "fixture-connection-one",
  is_active: true, root_ready: true, root_revision: 3,
};

async function fixture({ wait: waitOverride } = {}) {
  const root = mkdtempSync(join(tmpdir(), "swift-sim-adapter-"));
  const manifestPath = join(root, "compilations.json"); const artifact = join(root, "prepared.dylib");
  const bytes = Buffer.from("synthetic signed fixture bytes"); writeFileSync(artifact, bytes, { mode: 0o600 });
  const status = { prepared_delivery_protocol: 1, prepared_replacement_proof_protocol: 3, client_capabilities: ["prepared-delivery-v1", "receipt-v1", "replacement-proof-v2", "replacement-proof-v3"], client_identity: { ...identity }, has_connected_client: true };
  writeFileSync(manifestPath, JSON.stringify({ binaryIdentity: identity, binding: { projectPath: join(root, "Example.xcodeproj", "project.pbxproj"), projectRoot: root, scheme: "Example" }, sourceBaselines: {} }), { mode: 0o600 });
  let clock = 1000; const calls = []; let result; let prepareDigest = digest(bytes);
  const adapter = createLiveDeliveryAdapter({ manifestPath, compile: async (_record, options) => ({ path: artifact, mode: "swift-dynamic-replacement-bundle", receivedSignal: options?.cancellationSignal }),
    control: async (request) => { calls.push(structuredClone(request)); if (request.action === "status") return { success: true, data: status }; if (request.action === "prepare_dylib") return { success: true, data: { patch_digest: prepareDigest } }; return typeof result === "function" ? result(request) : result; },
    lock: (operation) => operation(), now: () => clock, wait: async (ms) => { clock += waitOverride ? ms : Math.max(ms, 1000); waitOverride?.(ms); },
  });
  const binding = await adapter.binding({});
  const record = { requestId: "fixture-request-one", scope: binding.scope, baselineRevision: 3, expiresAt: 100_000, claim: { token: "fixture-attempt-one" }, applyClaimToken: "fixture-attempt-one", preparedPatch: { path: artifact, patchDigest: digest(bytes) } };
  const observed = await adapter.inspect(record);
  const report = () => ({ request_id: record.requestId, patch_digest: record.preparedPatch.patchDigest, client_identity: { ...identity }, applied: true, dynamic_replacements: 1, root_revision: 4, refreshed: true, refresh_acknowledged: true });
  return { adapter, status, record, observed, calls, report, manifestPath, artifact, setResult(value) { result = value; }, setPrepareDigest(value) { prepareDigest = value; }, advance(ms) { clock += ms; }, cleanup() { rmSync(root, { recursive: true, force: true }); } };
}

test("source binding checks project and scheme without contacting the engine", async () => {
  const f = await fixture();
  try {
    const calls = f.calls.length;
    const source = f.adapter.sourceBinding({ project: f.record.scope.project, scheme: "Example" });
    assert.equal(source.scope.binaryIdentity, f.record.scope.binaryIdentity);
    assert.equal(f.calls.length, calls);
    assert.throws(() => f.adapter.sourceBinding({ project: "/different/Other.xcodeproj", scheme: "Example" }), { code: "LIVE_PROJECT_MISMATCH" });
    assert.throws(() => f.adapter.sourceBinding({ project: f.record.scope.project, scheme: "Other" }), { code: "LIVE_PROJECT_MISMATCH" });
  } finally { f.cleanup(); }
});

test("prepared proof requires exact request, signed digest, binary, process, replacement and newer revision", async () => {
  const f = await fixture();
  try {
    const mutations = [
      { request_id: "another-request" }, { patch_digest: "f".repeat(64) },
      { client_identity: { ...identity, process_nonce: "another-process" } },
      { client_identity: { ...identity, debug_dylib_uuid: "33333333-3333-3333-3333-333333333333" } },
      { root_revision: 3 }, { dynamic_replacements: 0 }, { applied: false },
    ];
    for (const mutation of mutations) {
      f.setResult({ success: true, data: { state: "completed", report: { ...f.report(), ...mutation } } });
      assert.equal(await f.adapter.apply(f.record, f.observed), null);
    }
    f.setResult({ success: true, data: { state: "completed", report: f.report() } });
    const proof = await f.adapter.apply(f.record, f.observed);
    assert.equal(proof.refreshed, true); assert.equal(proof.revision, 4); assert.equal(proof.requestId, f.record.requestId);
    assert.equal("client_identity" in proof, false); assert.equal("path" in proof, false);
  } finally { f.cleanup(); }
});

test("receipt polling accelerates early confirmation and preserves its deadline and proof", async () => {
  const waits = []; const f = await fixture({ wait: ms => waits.push(ms) });
  try {
    f.setResult(request => request.action === "prepared_receipt"
      ? { success: true, data: { state: "completed", report: f.report() } } : undefined);
    assert.equal((await f.adapter.apply(f.record, f.observed)).refreshed, true);
    assert.deepEqual(waits, [25]);
    waits.length = 0;
    f.setResult({ success: true, data: { state: "completed", report: { ...f.report(), patch_digest: "f".repeat(64) } } });
    assert.equal(await f.adapter.apply(f.record, f.observed), null);
    assert.equal(waits.reduce((a, b) => a + b, 0), 5000);
    assert.deepEqual(waits.slice(0, 12), Array(12).fill(25));
    assert(waits.slice(12).every(ms => ms === 100));
  } finally { f.cleanup(); }
});

test("application without refresh remains an incomplete applied proof", async () => {
  const f = await fixture();
  try {
    f.setResult({ success: true, data: { state: "completed", report: { ...f.report(), refreshed: false, refresh_acknowledged: false } } });
    const result = await f.adapter.apply(f.record, f.observed);
    assert.equal(result.applied, true); assert.equal(result.refreshed, false);
  } finally { f.cleanup(); }
});

test("an unknown or malformed native revision cannot establish a fresh-process baseline", async () => {
  const f = await fixture();
  try {
    for (const revision of [undefined, null, "0", -1, 0.5, NaN]) {
      f.status.client_identity.root_revision = revision;
      const observed = await f.adapter.inspect(f.record);
      assert.equal(observed.connected, false);
      assert.equal(observed.revision, null);
      assert.equal((await f.adapter.binding({})).verifiedProcess, false);
    }
    f.status.client_identity.root_revision = 0;
    assert.equal((await f.adapter.inspect(f.record)).connected, true);
    f.status.client_capabilities = "prepared-delivery-v1 receipt-v1 replacement-proof-v2";
    await assert.rejects(f.adapter.binding({}), { code: "LIVE_CLIENT_UPDATE_REQUIRED" });
  } finally { f.cleanup(); }
});

test("only authenticated current-attempt pre-admission rejection is retryable", async () => {
  const f = await fixture();
  try {
    const rejection = { ...f.report(), admission: "rejected-no-effect", error_code: "PREPARED_WAITING_FOR_FOREGROUND", applied: false, dynamic_replacements: 0, refreshed: false, refresh_acknowledged: false, attempt_id: f.record.claim.token };
    f.setResult({ success: true, data: { state: "rejected-no-effect", report: rejection } });
    const result = await f.adapter.apply(f.record, f.observed);
    assert.deepEqual(result.noEffect, { requestId: f.record.requestId, patchDigest: f.record.preparedPatch.patchDigest, sessionIdentity: f.record.scope.sessionIdentity, binaryIdentity: f.record.scope.binaryIdentity, attemptId: f.record.claim.token, admitted: false, applied: false, reasonCode: "PREPARED_WAITING_FOR_FOREGROUND" });
    for (const mutation of [{ attempt_id: "stale-attempt" }, { admission: "rejected" }, { refresh_acknowledged: true }, { dynamic_replacements: 1 }, { applied: true, dynamic_replacements: 0 }, { error_code: "ARBITRARY_FAILURE" }, { client_identity: { ...identity, process_nonce: "wrong-process" } }]) {
      f.setResult({ success: true, data: { state: "rejected-no-effect", report: { ...rejection, ...mutation } } });
      assert.equal(await f.adapter.apply(f.record, f.observed), null);
    }
  } finally { f.cleanup(); }
});

test("incomplete engines and legacy prepared patches fail closed", async () => {
  const f = await fixture();
  try {
    f.status.prepared_replacement_proof_protocol = 2;
    f.calls.length = 0;
    await assert.rejects(f.adapter.binding({}), { code: "LIVE_ENGINE_UPDATE_REQUIRED" });
    await assert.rejects(f.adapter.prepare(f.record, {}), { code: "LIVE_ENGINE_UPDATE_REQUIRED" });
    assert.equal(f.calls.some(call => call.action === "prepare_dylib" || call.action === "inject_prepared"), false);
    assert.throws(() => f.adapter.validatePrepared(f.record), { code: "LIVE_ENGINE_UPDATE_REQUIRED" });
  } finally { f.cleanup(); }
});

test("reachable old engines and clients require activation rather than promising queue completion", async () => {
  const f = await fixture();
  try {
    f.status.prepared_delivery_protocol = 0;
    await assert.rejects(f.adapter.binding({}), { code: "LIVE_ENGINE_UPDATE_REQUIRED" });
    f.status.prepared_delivery_protocol = 1; f.status.client_capabilities = [];
    await assert.rejects(f.adapter.binding({}), { code: "LIVE_CLIENT_UPDATE_REQUIRED" });
    f.status.client_capabilities = ["prepared-delivery-v1", "receipt-v1"];
    await assert.rejects(f.adapter.binding({}), { code: "LIVE_CLIENT_UPDATE_REQUIRED" });
    f.status.has_connected_client = false; delete f.status.client_identity;
    const binding = await f.adapter.binding({}); assert.equal(binding.verifiedProcess, false);
  } finally { f.cleanup(); }
});

test("preparation freezes the exact signed bytes and refuses changed signing output", async () => {
  const f = await fixture();
  try {
    const result = await f.adapter.prepare(f.record, {});
    assert.equal(result.patchDigest, f.record.preparedPatch.patchDigest);
    assert.equal(f.calls.filter((call) => call.action === "prepare_dylib").length, 1);
    f.setPrepareDigest("f".repeat(64));
    await assert.rejects(f.adapter.prepare(f.record, {}), { code: "PATCH_SIGNING_FAILED" });
  } finally { f.cleanup(); }
});

test("receipt recovery never retransmits patch bytes, including unknown or expired operations", async () => {
  const f = await fixture();
  try {
    f.setResult({ success: true, data: { state: "unknown" } }); f.calls.length = 0;
    assert.equal(await f.adapter.receipt(f.record, f.observed), null);
    assert.deepEqual(f.calls.map(call => call.action), ["prepared_receipt"]);
    assert.equal(f.calls[0].attempt_id, undefined); // old peers get cache reads only
    f.calls.length = 0;
    const observed = { ...f.observed, receiptRecovery: true };
    assert.equal(await f.adapter.receipt(f.record, observed), null);
    const request = f.calls[0];
    assert.equal(request.action, "prepared_receipt");
    assert.equal(request.request_id, f.record.requestId);
    assert.equal(request.patch_digest, f.record.preparedPatch.patchDigest);
    assert.equal(request.attempt_id, f.record.claim.token);
    assert.equal(request.baseline_revision, f.record.baselineRevision);
    assert.equal(request.expected_identity.process_nonce, f.record.scope.sessionIdentity);
    assert.equal("path" in request, false); assert.equal("expires_at_ms" in request, false);
    assert.equal(f.calls.length, 1);
    for (const incapable of [{ ...observed, supportsReceipts: false }, { ...observed, matchesBinary: false }]) {
      f.calls.length = 0; await f.adapter.receipt(f.record, incapable);
      assert.deepEqual(f.calls, [{ action: "prepared_receipt", request_id: f.record.requestId, patch_digest: f.record.preparedPatch.patchDigest }]);
    }
    f.advance(200_000); f.calls.length = 0;
    await f.adapter.receipt(f.record, observed);
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].attempt_id, f.record.claim.token);
  } finally { f.cleanup(); }
});

test("receipt query recovery requires both matching native and engine capabilities", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.adapter.inspect(f.record)).receiptRecovery, false);
    f.status.prepared_receipt_recovery_protocol = 1;
    assert.equal((await f.adapter.inspect(f.record)).receiptRecovery, false);
    f.status.client_capabilities.push("prepared-receipt-query-v1");
    assert.equal((await f.adapter.inspect(f.record)).receiptRecovery, true);
    delete f.status.prepared_receipt_recovery_protocol;
    assert.equal((await f.adapter.inspect(f.record)).receiptRecovery, false);
  } finally { f.cleanup(); }
});

test("native attempt fences require negotiated support and exact explicit no-effect proof", async () => {
  const f = await fixture();
  try {
    f.record.preparedPatch.replacementProof = { version: 3, swift_replacements: 1, objc_callbacks: [] };
    f.status.prepared_receipt_recovery_protocol = 1;
    f.status.prepared_receipt_fence_protocol = 1;
    assert.equal((await f.adapter.inspect(f.record)).receiptFence, false);
    f.status.client_capabilities.push("prepared-receipt-query-v1", "prepared-receipt-fence-v1");
    const observed = await f.adapter.inspect(f.record);
    assert.equal(observed.receiptFence, true);
    const rejection = { ...f.report(), admission: "rejected-no-effect", error_code: "PREPARED_ATTEMPT_FENCED",
      attempt_fenced: true, applied: false, dynamic_replacements: 0, refreshed: false, refresh_acknowledged: false,
      attempt_id: f.record.applyClaimToken, replacement_proof_version: 3,
      coverage_digest: replacementCoverageDigest(f.record.preparedPatch.replacementProof) };
    f.setResult({ success: true, data: { state: "rejected-no-effect", report: rejection } });
    f.calls.length = 0;
    const result = await f.adapter.receipt(f.record, observed);
    assert.equal(result.noEffect.attemptFenced, true);
    assert.equal(result.noEffect.reasonCode, "PREPARED_ATTEMPT_FENCED");
    assert.deepEqual(f.calls.map(c => c.action), ["prepared_receipt"]);
    assert.equal(f.calls[0].fence_unadmitted, true);
    assert.equal("path" in f.calls[0], false);
    for (const mutation of [{ attempt_fenced: undefined }, { attempt_fenced: false }, { attempt_id: "late-attempt" },
      { coverage_digest: "f".repeat(64) }, { client_identity: { ...identity, process_nonce: "another" } }, { applied: true }]) {
      f.setResult({ success: true, data: { state: "rejected-no-effect", report: { ...rejection, ...mutation } } });
      assert.equal(await f.adapter.receipt(f.record, observed), null);
    }
    f.setResult({ success: true, data: { state: "rejected-no-effect", report: rejection } });
    assert.equal(await f.adapter.receipt(f.record, { ...observed, receiptFence: false }), null);
    f.status.client_capabilities = f.status.client_capabilities.filter(c => c !== "prepared-receipt-query-v1");
    assert.equal((await f.adapter.inspect(f.record)).receiptFence, false);
  } finally { f.cleanup(); }
});

test("unsafe capture metadata fails closed without exposing its private contents", async () => {
  const f = await fixture();
  try {
    chmodSync(f.manifestPath, 0o644);
    await assert.rejects(f.adapter.binding({}), (error) => error.code === "LIVE_BINARY_PROVENANCE_REQUIRED" && !error.message.includes(f.manifestPath));
  } finally { f.cleanup(); }
});

function completeCallbackFixture(f) {
  const callback = { class_name: "FixtureCoordinator", selector: "callback:", replacement_selector: "replacement:", type_encoding: "v24@0:8@16" };
  const expected = { version: 3, swift_replacements: 0, objc_callbacks: [callback] };
  f.record.preparedPatch.replacementProof = expected;
  f.status.prepared_replacement_proof_protocol = 3;
  f.status.client_capabilities.push("replacement-proof-v3");
  return { ...f.report(), succeeded: true, admission: "applied", state_uncertain: false, attempt_id: f.record.claim.token,
    replacement_proof_version: 3, coverage_digest: replacementCoverageDigest(expected),
    expected_swift_replacements: 0, dynamic_replacements: 0, objc_replacements: 1,
    represented_replacements: 1, complete_replacement_coverage: true,
    objc_callback_proofs: [{ ...callback, owns_selector: true, implementation_matches: true,
      encoding_matches: true, implementation_in_patch: true, previous_implementation_changed: true, verified: true }] };
}

test("a matched post-load native failure stops apply polling without becoming a retry or success", async () => {
  const f = await fixture();
  try {
    const report = { ...completeCallbackFixture(f), succeeded: false, applied: false, state_uncertain: true,
      admission: "uncertain-after-load", error_code: "PREPARED_REPLACEMENT_COVERAGE_UNPROVEN" };
    const observed = await f.adapter.inspect(f.record);
    f.setResult({ success: true, data: { state: "completed", report } });
    f.calls.length = 0;
    assert.deepEqual(await f.adapter.apply(f.record, observed), { uncertain: report.error_code });
    assert.deepEqual(f.calls.map(call => call.action), ["inject_prepared"]);
    assert.equal(await f.adapter.receipt(f.record, observed), null);
    f.setResult({ success: true, data: { state: "completed", report: { ...report, attempt_id: "old-attempt" } } });
    assert.equal(await f.adapter.apply(f.record, observed), null);
  } finally { f.cleanup(); }
});

test("preserved refresh negotiates both peers and cannot borrow an ordinary remount receipt", async () => {
  const f = await fixture();
  try {
    const report = completeCallbackFixture(f);
    f.record.preparedPatch.refreshStrategy = "preserve-state-v1";
    assert.equal((await f.adapter.inspect(f.record)).connected, false);
    f.status.state_preserving_refresh_protocol = 1;
    assert.equal((await f.adapter.inspect(f.record)).connected, false);
    f.status.client_capabilities.push("state-preserving-refresh-v1");
    const observed = await f.adapter.inspect(f.record);
    assert.equal(observed.connected, true);
    for (const strategy of [undefined, "remount"]) {
      f.setResult({ success: true, data: { state: "completed", report: { ...report, refresh_strategy: strategy } } });
      assert.equal(await f.adapter.apply(f.record, observed), null);
    }
    f.setResult({ success: true, data: { state: "completed", report: { ...report, refresh_strategy: "preserve-state-v1" } } });
    assert.equal((await f.adapter.apply(f.record, observed)).refreshStrategy, "preserve-state-v1");
    assert.equal(f.calls.findLast(call => call.action === "inject_prepared").refresh_strategy, "preserve-state-v1");
  } finally { f.cleanup(); }
});

test("v3 adapter accepts exact Objective-C-only proof with zero native Swift replacements", async () => {
  const f = await fixture();
  try {
    const report = completeCallbackFixture(f); const observed = await f.adapter.inspect(f.record);
    assert.equal(observed.connected, true);
    f.setResult({ success: true, data: { state: "completed", report } });
    assert.equal((await f.adapter.apply(f.record, observed)).refreshed, true);
    assert.deepEqual(f.calls.findLast(call => call.action === "inject_prepared").replacement_proof, f.record.preparedPatch.replacementProof);
    for (const mutation of [{ dynamic_replacements: true }, { expected_swift_replacements: false },
      { objc_replacements: "1" }, { complete_replacement_coverage: 1 }, { attempt_id: "stale-attempt" },
      { coverage_digest: "0".repeat(64) }, { objc_callback_proofs: [] }, { root_revision: true },
      { applied: 1 }, { admission: "uncertain-after-load" }, { state_uncertain: true }, { succeeded: false }]) {
      f.setResult({ success: true, data: { state: "completed", report: { ...report, ...mutation } } });
      assert.equal(await f.adapter.apply(f.record, observed), null, JSON.stringify(mutation));
    }
    f.setResult({ success: true, data: { state: "completed", report: { ...report,
      objc_callback_proofs: [{ ...report.objc_callback_proofs[0], implementation_in_patch: 1 }] } } });
    assert.equal(await f.adapter.apply(f.record, observed), null);
  } finally { f.cleanup(); }
});

test("v3 prepared records require both engine and client capability", async () => {
  const f = await fixture();
  try {
    completeCallbackFixture(f);
    assert.equal((await f.adapter.inspect(f.record)).connected, true);
    f.status.prepared_replacement_proof_protocol = 2;
    assert.equal((await f.adapter.inspect(f.record)).connected, false);
    f.status.prepared_replacement_proof_protocol = 3;
    f.status.client_capabilities = f.status.client_capabilities.filter(value => value !== "replacement-proof-v3");
    assert.equal((await f.adapter.inspect(f.record)).connected, false);
  } finally { f.cleanup(); }
});

test("v3 no-effect retry cannot discard uncertain or mismatched callback coverage", async () => {
  const f = await fixture();
  try {
    const report = { ...completeCallbackFixture(f), succeeded: false, admission: "rejected-no-effect",
      error_code: "PREPARED_WAITING_FOR_FOREGROUND", applied: false, refreshed: false,
      refresh_acknowledged: false, objc_replacements: 0, represented_replacements: 0,
      complete_replacement_coverage: false, objc_callback_proofs: [] };
    const observed = await f.adapter.inspect(f.record);
    f.setResult({ success: true, data: { state: "rejected-no-effect", report } });
    assert.equal((await f.adapter.apply(f.record, observed)).noEffect.admitted, false);
    for (const mutation of [{ state_uncertain: true }, { coverage_digest: "0".repeat(64) },
      { replacement_proof_version: 2 }, { objc_replacements: 1 }]) {
      f.setResult({ success: true, data: { state: "rejected-no-effect", report: { ...report, ...mutation } } });
      assert.equal(await f.adapter.apply(f.record, observed), null, JSON.stringify(mutation));
    }
  } finally { f.cleanup(); }
});


test("inspection cache observes native status every turn and never masks capture changes or permissions", async () => {
  const f = await fixture();
  try {
    const prior = f.calls.filter(c => c.action === "status").length;
    for (let i = 0; i < 30; i++) await f.adapter.inspect(f.record);
    assert.equal(f.calls.filter(c => c.action === "status").length - prior, 30);
    f.status.has_connected_client = false;
    assert.equal((await f.adapter.inspect(f.record)).connected, false);
    chmodSync(f.manifestPath, 0o644);
    await assert.rejects(f.adapter.inspect(f.record), { code: "LIVE_BINARY_PROVENANCE_REQUIRED" });
    chmodSync(f.manifestPath, 0o600);
    const manifest = new NodeAtomicFileStore().readJSONSync(f.manifestPath);
    manifest.binaryIdentity = { ...identity, build_number: "999" };
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    assert.equal((await f.adapter.inspect(f.record)).matchesBinary, false);
    manifest.sourceBaselines = null; writeFileSync(f.manifestPath, JSON.stringify(manifest));
    await assert.rejects(f.adapter.binding({}), { code: "LIVE_BINARY_PROVENANCE_REQUIRED" });
  } finally { f.cleanup(); }
});


test("inspection exposes qualified capture, compiler and signing readiness separately from phone absence", async () => {
  const f = await fixture();
  try {
    f.status.has_connected_client = false;
    f.status.codesigning_identity_configured = false;
    f.status.captured_compilations = 0;
    let observed = await f.adapter.inspect(f.record);
    assert.equal(observed.engineReachable, true); assert.equal(observed.engineAvailable, true);
    assert.equal(observed.captureMatches, true); assert.equal(observed.connected, false);
    assert.equal(observed.signingReady, false); assert.equal(observed.compilerReady, false);
    f.status.codesigning_identity_configured = true; f.status.captured_compilations = 861;
    observed = await f.adapter.inspect(f.record);
    assert.equal(observed.signingReady, true); assert.equal(observed.compilerReady, true);
    observed = await f.adapter.inspect({ ...f.record, scope: { ...f.record.scope, binaryIdentity: "different-binary" } });
    assert.equal(observed.captureMatches, false);
  } finally { f.cleanup(); }
});


test("a prepared patch still requires the qualified capture to be readable", async () => {
  const f = await fixture();
  try {
    rmSync(f.manifestPath);
    await assert.rejects(f.adapter.inspect(f.record), { code: "LIVE_BINARY_PROVENANCE_REQUIRED" });
  } finally { f.cleanup(); }
});


test("new stateful components require their exact native slot-count capability", async () => {
  const f = await fixture();
  try {
    f.record.preparedPatch.statefulComponentProtocol = 1;
    assert.equal((await f.adapter.inspect(f.record)).connected, false);
    assert.equal((await f.adapter.inspect(f.record)).statefulComponentClient, false);
    f.status.client_capabilities.push("stateful-components-v1");
    assert.equal((await f.adapter.inspect(f.record)).connected, true);
  } finally { f.cleanup(); }
});

test("state-slot capability gates only patches that need added State and reports known-old bootstrap", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.adapter.inspect(f.record)).connected, true);
    assert.equal((await f.adapter.binding({})).addedStateSupported, false);
    f.record.preparedPatch.addedStateProtocol = 1;
    f.record.preparedPatch.addedStateGeneration = 1;
    assert.equal((await f.adapter.inspect(f.record)).connected, false);
    f.status.client_capabilities.push("added-state-slots-v1");
    assert.equal((await f.adapter.inspect(f.record)).connected, true);
    assert.equal((await f.adapter.binding({})).addedStateSupported, true);
    f.status.has_connected_client = false;
    assert.equal((await f.adapter.binding({})).addedStateSupported, undefined, "absence is not an old-SDK attestation");
  } finally { f.cleanup(); }
});
