#!/usr/bin/env node
import { createServer } from "node:http";
import { existsSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { createManagedDeliveryBroker } from "./broker.js";
import { cloudflareManagedTunnels } from "./cloudflare.js";
import { ensureDirectoryModeSync } from "../src/infrastructure/nodeAtomicFileStore.js";

const env = process.env;
const stateDirectory = resolve(required("SWIFT_SIM_BROKER_STATE"));
if (!existsSync(stateDirectory)) ensureDirectoryModeSync(stateDirectory, 0o700);
const state = lstatSync(stateDirectory);
if (!state.isDirectory() || state.mode & 0o077 || state.uid !== process.getuid?.())
  throw new Error("The broker state directory must be private to the service user.");
// New SQLite, WAL and journal files are private by default.
process.umask(0o077);
const databasePath = join(stateDirectory, "enrollment.sqlite");
if (existsSync(databasePath)) {
  const file = lstatSync(databasePath);
  if (!file.isFile() || file.mode & 0o077 || file.uid !== process.getuid?.())
    throw new Error("The enrollment database must be private to the service user.");
}
const broker = createManagedDeliveryBroker({
  databasePath,
  publicOrigin: required("SWIFT_SIM_BROKER_ORIGIN"),
  adminToken: required("SWIFT_SIM_BROKER_ADMIN_TOKEN"),
  maxTunnels: Number(env.SWIFT_SIM_BROKER_CAPACITY || 900),
  provider: cloudflareManagedTunnels({
    accountID: required("CLOUDFLARE_ACCOUNT_ID"),
    zoneID: required("CLOUDFLARE_ZONE_ID"),
    domain: required("SWIFT_SIM_INSTALL_DOMAIN"),
    apiToken: required("CLOUDFLARE_API_TOKEN"),
  }),
});

const server = createServer({ requestTimeout: 65_000 }, async (req, res) => {
  try {
    const payload = req.method === "POST" ? await readSmallJSON(req) : null;
    const response = await broker.execute({
      method: req.method,
      path: req.url,
      authorization: req.headers.authorization,
      payload,
    });
    send(res, response.status, response.body, response.retryAfter);
  } catch (error) {
    const invalid = error instanceof SyntaxError;
    send(res, invalid ? 400 : 503, {
      error: invalid ? "Invalid request." : "Install delivery is temporarily unavailable.",
    });
  }
});
server.listen(Number(env.SWIFT_SIM_BROKER_PORT || 47319), "127.0.0.1");

let sweeping = null;
const timer = setInterval(() => {
  sweeping ||= broker
    .sweep()
    .catch(() => console.error("Managed delivery maintenance could not complete."))
    .finally(() => {
      sweeping = null;
    });
}, 15 * 60_000).unref();
const stop = () => {
  clearInterval(timer);
  server.close(async () => {
    await sweeping;
    broker.close();
  });
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

async function readSmallJSON(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 2048) throw new SyntaxError("Invalid request.");
    chunks.push(chunk);
  }
  return length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
}

function send(res, status, body, retryAfter) {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...(retryAfter ? { "retry-after": retryAfter } : {}),
  });
  res.end(JSON.stringify(body));
}

function required(name) {
  if (!env[name]) throw new Error(`Missing service setting ${name}.`);
  return env[name];
}
