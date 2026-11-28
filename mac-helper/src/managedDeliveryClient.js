import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { NodeAtomicFileStore } from "./infrastructure/nodeAtomicFileStore.js";
import {
  httpsOrigin,
  managedCredential,
  managedTunnelID,
  MANAGED_DELIVERY_RETRY,
  MANAGED_DELIVERY_UNAVAILABLE,
  retryAfterSeconds,
} from "./managedDeliveryProtocol.js";

const files = new NodeAtomicFileStore();
export const managedDeliveryEnrollmentPath = () =>
  join(homedir(), ".swift-sim", "managed-delivery.json");

export function managedDeliveryEnabled(path = managedDeliveryEnrollmentPath()) {
  try {
    files.readPrivateJSONSync(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    // A broken enrollment must not silently put a build on a public Quick Tunnel.
    return true;
  }
}

export function importManagedDeliveryEnrollment(source, target = managedDeliveryEnrollmentPath()) {
  const invitation = files.readPrivateJSONSync(source);
  const brokerURL = httpsOrigin(invitation.brokerURL);
  if (!brokerURL || !managedCredential(invitation.enrollmentToken))
    throw new Error("The Swift Sim delivery enrollment file is invalid.");
  try {
    files.writeJSONSync(
      target,
      {
        brokerURL,
        enrollmentToken: invitation.enrollmentToken,
        installationCredential: randomBytes(32).toString("base64url"),
      },
      { mode: 0o600, createParentMode: 0o700, replace: false, syncDirectory: true },
    );
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const existing = files.readPrivateJSONSync(target);
    if (existing.brokerURL !== brokerURL) throw error;
    if (
      managedConnection(existing.connection) ||
      existing.enrollmentToken === invitation.enrollmentToken
    )
      return false;
    // The broker may have claimed the first invitation even if provisioning
    // failed before this Mac could save its connector credentials.
    files.writeJSONSync(
      target,
      {
        ...existing,
        enrollmentToken: invitation.enrollmentToken,
      },
      { mode: 0o600, createParentMode: 0o700, replace: true, syncDirectory: true },
    );
    return true;
  }
}

export async function connectManagedDelivery(
  path,
  { fetchImpl = fetch, refreshToken = false } = {},
) {
  let saved;
  try {
    saved = files.readPrivateJSONSync(path);
  } catch {
    throw managedDeliveryError();
  }
  const origin = httpsOrigin(saved.brokerURL);
  if (!origin || !managedCredential(saved.installationCredential)) throw managedDeliveryError();
  const cached = managedConnection(saved.connection);
  try {
    const response = await fetchImpl(`${origin}/v1/tunnel`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${saved.installationCredential}`,
        "content-type": "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(35_000),
      body: JSON.stringify({
        ...(managedCredential(saved.enrollmentToken)
          ? { enrollmentToken: saved.enrollmentToken }
          : {}),
        ...(cached && !refreshToken ? { tunnelID: cached.tunnelID } : {}),
      }),
    });
    if (response.status === 401 || response.status === 403)
      throw managedDeliveryError({ permanent: true, enrollmentRequired: !cached });
    if (!response.ok)
      throw managedDeliveryError({
        retryAfter: retryAfterSeconds(response.headers.get("retry-after")),
      });
    const payload = await response.json();
    const connection = managedConnection({
      ...payload,
      connectorToken:
        payload.connectorToken ||
        (payload.tunnelID === cached?.tunnelID ? cached.connectorToken : ""),
    });
    if (!connection || (!payload.connectorToken && connection.baseURL !== cached?.baseURL))
      throw managedDeliveryError({ permanent: true });
    if (!cached || saved.enrollmentToken || JSON.stringify(connection) !== JSON.stringify(cached))
      files.writeJSONSync(
        path,
        {
          brokerURL: origin,
          installationCredential: saved.installationCredential,
          connection,
        },
        { mode: 0o600, createParentMode: 0o700, replace: true, syncDirectory: true },
      );
    return connection;
  } catch (error) {
    if (cached && !refreshToken && !error?.permanent) return cached;
    throw error?.code === MANAGED_DELIVERY_UNAVAILABLE ? error : managedDeliveryError();
  }
}

function managedConnection(payload) {
  const baseURL = httpsOrigin(payload?.baseURL);
  if (
    !baseURL ||
    !managedTunnelID(payload?.tunnelID) ||
    !/^[A-Za-z0-9_+\/=-]{20,4096}$/.test(payload?.connectorToken || "")
  )
    return null;
  return { baseURL, tunnelID: payload.tunnelID, connectorToken: payload.connectorToken };
}

export function managedDeliveryError({
  retryAfter = 30,
  permanent = false,
  enrollmentRequired = false,
} = {}) {
  const message = enrollmentRequired
    ? "The build is saved. Import a fresh managed delivery invitation with swift-sim setup --delivery-enrollment-file."
    : permanent
      ? "The build is saved. Ask the operator to restore this Mac's managed delivery enrollment."
      : MANAGED_DELIVERY_RETRY;
  return Object.assign(new Error(message), {
    code: MANAGED_DELIVERY_UNAVAILABLE,
    retryAfter,
    permanent,
    enrollmentRequired,
  });
}
