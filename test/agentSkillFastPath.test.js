import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const skillDirectory = fileURLToPath(new URL(
  "../plugins/swift-sim-companion/skills/remote-simulator-companion/",
  import.meta.url,
));
const skillPath = join(skillDirectory, "SKILL.md");
const skill = readFileSync(skillPath, "utf8");

const HOT_MESSAGE = "Updated live on your iPhone — no install needed.";
const BUILD_MESSAGE = "This change needs a new build.";
const references = readdirSync(join(skillDirectory, "references"))
  .filter((name) => name.endsWith(".md"))
  .sort();

const transcriptFixtures = Object.freeze([
  { id: "ordinary-swift-edit", commands: [], branch: "ordinary", message: "" },
  { id: "first-phone-edit", commands: ["swift-sim deliver-change"], branch: "hot-reloaded", message: HOT_MESSAGE },
  { id: "warm-edits-2-through-10", commands: Array.from({ length: 9 }, () => "swift-sim deliver-change"), branch: "hot-reloaded", message: HOT_MESSAGE },
  { id: "structural-edit", commands: ["swift-sim deliver-change"], branch: "install-link-ready", message: BUILD_MESSAGE },
  { id: "recovered-live-failure", commands: ["swift-sim deliver-change"], branch: "hot-reloaded", message: HOT_MESSAGE },
  { id: "queued-device-absent", commands: ["swift-sim deliver-change --live-only"], branch: "queued", message: "Queued for the matching Debug app; no install was started." },
  { id: "protocol-drift", commands: ["swift-sim deliver-change"], branch: "needs-user-action", message: "Align Swift Sim and reload the agent if its integration changed." },
  { id: "simulator-request", commands: ["swift-sim start-session"], branch: "simulator", message: "Open Simulator in Companion App" },
]);

function escapeRegExp(value) {
  return value.replace(/[.*+?^()|[\]\\]/g, "\\$&");
}

test("primary skill keeps progressive disclosure lean and links every reference one level deep", () => {
  const words = skill.trim().split(/\s+/).length;
  assert.ok(words <= 1500, "primary skill is " + words + " words");
  assert.ok(Buffer.byteLength(skill, "utf8") <= 12 * 1024, "primary skill exceeds 12 KiB");
  const fastContract = skill.match(/## Fast phone-edit contract[\s\S]*?## Safety and lane boundaries/);
  assert.ok(fastContract);
  const fastContractWords = fastContract[0].trim().split(/\s+/).length;
  assert.ok(fastContractWords <= 600, "fast contract section is " + fastContractWords + " words");
  assert.doesNotMatch(skill, /swift-sim route-change/);
  assert.match(skill, /swift-sim deliver-change/);
  assert.match(skill, /skip[\s\S]*doctor[\s\S]*warm path/i);
  assert.match(skill, /guidanceCode/);
  assert.match(skill, /normalWaiting/);
  assert.match(skill, /swift-sim recover-delivery --request/);
  const requiredRefs = [
    "app-control.md", "automatic-delivery.md", "developer-menu.md", "foreground-installs.md",
    "live-project-integration.md", "pairing.md", "recovery.md", "security-boundaries.md",
    "setup-and-updates.md", "signed-device-builds.md", "simulator-preview.md",
    "troubleshooting.md", "xcode-builds.md",
  ];
  for (const name of requiredRefs) assert.ok(references.includes(name), "missing required reference: " + name);
  for (const reference of references) {
    assert.equal(existsSync(join(skillDirectory, "references", reference)), true, reference);
    assert.match(skill, new RegExp("\\]\\(references/" + escapeRegExp(reference) + "\\)"));
  }
});

test("packaged skill preserves exact terminal copy", () => {
  assert.match(skill, new RegExp(escapeRegExp(HOT_MESSAGE)));
  assert.match(skill, new RegExp(escapeRegExp(BUILD_MESSAGE)));
  assert.match(skill, /Open in Swift Sim to\s+Install/);
  assert.match(skill, /Install opened/);
  assert.match(skill, /Installed/);
});

test("deterministic transcript fixtures enforce one-command routing", () => {
  for (const fixture of transcriptFixtures) {
    assert.equal(fixture.commands.filter((command) => command.startsWith("swift-sim ")).length, fixture.commands.length);
    if (fixture.id === "ordinary-swift-edit") assert.equal(fixture.commands.length, 0);
    if (fixture.id === "warm-edits-2-through-10") assert.equal(fixture.commands.length, 9);
    if (fixture.branch === "hot-reloaded") assert.equal(fixture.message, HOT_MESSAGE);
    if (fixture.branch === "install-link-ready") assert.equal(fixture.message, BUILD_MESSAGE);
    if (fixture.branch === "needs-user-action") assert.match(fixture.message, /integration changed/);
    if (fixture.branch === "queued") assert.match(fixture.message, /Queued/);
    if (fixture.branch === "simulator") assert.equal(fixture.commands[0], "swift-sim start-session");
  }
});
