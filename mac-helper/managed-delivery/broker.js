import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { httpsOrigin, managedCredential } from "../src/managedDeliveryProtocol.js";

const DAY = 86_400_000;
const digest = (value) => createHash("sha256").update(value).digest("hex");

export function createManagedDeliveryBroker({
  databasePath,
  provider,
  adminToken,
  publicOrigin,
  maxTunnels = 900,
  now = Date.now,
}) {
  const origin = httpsOrigin(publicOrigin);
  if (!origin || !managedCredential(adminToken) || !Number.isInteger(maxTunnels) || maxTunnels < 1)
    throw new Error(
      "Set the broker's HTTPS origin, admin credential, and managed tunnel capacity.",
    );
  const adminHash = Buffer.from(digest(adminToken), "hex");
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS installations (
      id TEXT PRIMARY KEY,
      invitation TEXT NOT NULL UNIQUE,
      invitation_expires INTEGER NOT NULL,
      credential TEXT UNIQUE,
      last_used INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle', 'reserved', 'ready')),
      tunnel_id TEXT
    ) STRICT;
  `);
  const byID = db.prepare("SELECT * FROM installations WHERE id = ?");
  const byInvite = db.prepare("SELECT * FROM installations WHERE invitation = ?");
  const byCredential = db.prepare("SELECT * FROM installations WHERE credential = ?");
  const pending = new Map();
  let providerRetryAt = 0;

  function capacity() {
    return db.prepare("SELECT count(*) AS used FROM installations WHERE state <> 'idle'").get()
      .used;
  }

  // One in-flight provider reconciliation per installation. SQLite records the
  // capacity reservation before any provider mutation so a restart can recover
  // a tunnel or DNS record created before the response was lost.
  async function exclusively(id, operation) {
    if (pending.has(id)) return result(503, { error: "Delivery is being prepared." }, 2);
    const task = Promise.resolve().then(operation);
    pending.set(id, task);
    try {
      return await task;
    } finally {
      pending.delete(id);
    }
  }

  async function provision(installation, knownTunnelID) {
    return exclusively(installation.id, async () => {
      const row = byID.get(installation.id);
      db.prepare("UPDATE installations SET last_used = ? WHERE id = ?").run(now(), row.id);
      if (row.state === "ready" && knownTunnelID === row.tunnel_id)
        return result(200, {
          tunnelID: row.tunnel_id,
          baseURL: `https://${provider.hostname(row.id)}`,
        });
      if (providerRetryAt > now()) return unavailable();
      if (row.state === "idle") {
        if (capacity() >= maxTunnels)
          return result(503, { error: "Install delivery is temporarily unavailable." }, 300);
        db.prepare("UPDATE installations SET state = 'reserved' WHERE id = ?").run(row.id);
      }
      try {
        const hostname = provider.hostname(row.id);
        const tunnelID = row.tunnel_id || (await provider.provision(tunnelName(row.id), hostname));
        db.prepare("UPDATE installations SET tunnel_id = ?, state = 'ready' WHERE id = ?").run(
          tunnelID,
          row.id,
        );
        const connectorToken = await provider.token(tunnelID);
        if (
          typeof connectorToken !== "string" ||
          !/^[A-Za-z0-9_+\/=-]{20,4096}$/.test(connectorToken)
        )
          return unavailable();
        return result(200, { tunnelID, baseURL: `https://${hostname}`, connectorToken });
      } catch (error) {
        noteThrottle(error);
        return unavailable();
      }
    });
  }

  function noteThrottle(error) {
    if (Number.isFinite(error?.retryAfter))
      providerRetryAt = Math.max(providerRetryAt, now() + error.retryAfter * 1000);
  }

  function unavailable() {
    return result(
      503,
      { error: "Install delivery is temporarily unavailable." },
      Math.max(30, Math.ceil((providerRetryAt - now()) / 1000)),
    );
  }

  async function execute({ method, path, authorization, payload }) {
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization || "")?.[1];
    if (!bearer) return result(401, { error: "Unauthorized." });
    const credential = digest(bearer);
    if (path === "/admin/enrollments" || path === "/admin/status") {
      if (!timingSafeEqual(Buffer.from(credential, "hex"), adminHash))
        return result(401, { error: "Unauthorized." });
      if (method === "GET" && path.endsWith("/status"))
        return result(200, { used: capacity(), limit: maxTunnels });
      if (method === "POST" && path.endsWith("/enrollments")) {
        const invite = randomBytes(32).toString("base64url");
        db.prepare(
          "INSERT INTO installations (id, invitation, invitation_expires, last_used) VALUES (?, ?, ?, ?)",
        ).run(randomUUID(), digest(invite), now() + DAY, now());
        return result(201, { brokerURL: origin, enrollmentToken: invite });
      }
    }
    if (method === "POST" && path === "/v1/tunnel") {
      let row = byCredential.get(credential);
      if (!row && managedCredential(payload?.enrollmentToken)) {
        const authorized = byInvite.get(digest(payload.enrollmentToken));
        if (authorized && !authorized.credential && authorized.invitation_expires > now()) {
          db.prepare("UPDATE installations SET credential = ?, last_used = ? WHERE id = ?").run(
            credential,
            now(),
            authorized.id,
          );
          row = byID.get(authorized.id);
        }
      }
      if (!row) return result(401, { error: "This Mac is not enrolled for install delivery." });
      return provision(row, payload?.tunnelID);
    }
    return result(404, { error: "Not found." });
  }

  async function sweep() {
    db.prepare(
      "DELETE FROM installations WHERE credential IS NULL AND invitation_expires <= ?",
    ).run(now());
    const cutoff = now() - 30 * DAY;
    if (providerRetryAt > now()) return;
    const stale = db
      .prepare(
        "SELECT id FROM installations WHERE state <> 'idle' AND last_used < ? ORDER BY last_used LIMIT 16",
      )
      .all(cutoff);
    for (const { id } of stale) {
      if (providerRetryAt > now()) break;
      await exclusively(id, async () => {
        const row = byID.get(id);
        if (row.last_used >= cutoff || row.state === "idle") return;
        try {
          if (await provider.retire(tunnelName(id), provider.hostname(id), row.tunnel_id)) {
            db.prepare(
              "UPDATE installations SET state = 'idle', tunnel_id = NULL WHERE id = ?",
            ).run(id);
          } else {
            // A connector is still active. Keep its allocation and clear it from the stale queue.
            db.prepare("UPDATE installations SET last_used = ? WHERE id = ?").run(now(), id);
          }
        } catch (error) {
          noteThrottle(error);
        }
      });
    }
  }

  return { execute, sweep, close: () => db.close() };
}

function tunnelName(id) {
  return `swift-sim-${id}`;
}

function result(status, body, retryAfter) {
  return { status, body, retryAfter };
}
