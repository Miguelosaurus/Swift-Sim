import {
  MANAGED_DELIVERY_PORT,
  managedTunnelID,
  retryAfterSeconds,
} from "../src/managedDeliveryProtocol.js";

// This client runs only on the enrollment server. The Mac receives a
// connector token for its own tunnel and never receives an account API token.
export function cloudflareManagedTunnels({
  accountID,
  zoneID,
  domain,
  apiToken,
  fetchImpl = fetch,
}) {
  if (
    ![accountID, zoneID].every((id) => /^[a-f0-9]{32}$/i.test(id || "")) ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain || "") ||
    !apiToken
  )
    throw new Error("Cloudflare delivery requires an account, zone, domain, and API token.");
  const tunnels = `/accounts/${accountID}/cfd_tunnel`;
  const dns = `/zones/${zoneID}/dns_records`;

  async function request(path, { method = "GET", body, missing = false } = {}) {
    const response = await fetchImpl(`https://api.cloudflare.com/client/v4${path}`, {
      method,
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (missing && response.status === 404) return null;
    if (response.status === 429)
      throw Object.assign(new Error("Cloudflare is throttling provisioning."), {
        retryAfter: retryAfterSeconds(response.headers.get("retry-after")),
      });
    if (!response.ok) throw new Error("Cloudflare could not complete provisioning.");
    const envelope = await response.json();
    if (envelope.success !== true)
      throw new Error("Cloudflare did not confirm the requested operation.");
    return envelope.result;
  }

  async function findTunnel(name) {
    const results = await request(`${tunnels}?name=${encodeURIComponent(name)}&is_deleted=false`);
    if (!Array.isArray(results)) throw new Error("Cloudflare tunnel listing was invalid.");
    const matches = results.filter((tunnel) => tunnel?.name === name && !tunnel.deleted_at);
    if (matches.length > 1 || (matches[0] && !managedTunnelID(matches[0].id)))
      throw new Error("Cloudflare tunnel identity is ambiguous.");
    return matches[0] || null;
  }

  async function findDNS(hostname) {
    const records = await request(`${dns}?name.exact=${encodeURIComponent(hostname)}`);
    if (!Array.isArray(records)) throw new Error("Cloudflare DNS listing was invalid.");
    const matches = records.filter((record) => record?.name === hostname);
    if (matches.length > 1) throw new Error("Cloudflare DNS identity is ambiguous.");
    return matches[0] || null;
  }

  function ownedDNS(record, tunnelID) {
    return (
      record?.type === "CNAME" &&
      record.proxied === true &&
      record.content === `${tunnelID}.cfargotunnel.com` &&
      /^[a-f0-9]{32}$/i.test(record.id || "")
    );
  }

  return {
    hostname(id) {
      return `install-${id.replaceAll("-", "")}.${domain}`;
    },
    async provision(name, hostname) {
      const tunnel =
        (await findTunnel(name)) ||
        (await request(tunnels, {
          method: "POST",
          body: { name, config_src: "cloudflare" },
        }));
      if (!managedTunnelID(tunnel?.id))
        throw new Error("Cloudflare returned an invalid tunnel identity.");
      const existing = await findDNS(hostname);
      if (existing && !ownedDNS(existing, tunnel.id))
        throw new Error("The managed install hostname is already in use.");
      await request(`${tunnels}/${tunnel.id}/configurations`, {
        method: "PUT",
        body: {
          config: {
            ingress: [
              { hostname, service: `http://127.0.0.1:${MANAGED_DELIVERY_PORT}` },
              { service: "http_status:404" },
            ],
          },
        },
      });
      if (!existing)
        await request(dns, {
          method: "POST",
          body: {
            type: "CNAME",
            name: hostname,
            content: `${tunnel.id}.cfargotunnel.com`,
            proxied: true,
            ttl: 1,
          },
        });
      return tunnel.id;
    },
    token(id) {
      return request(`${tunnels}/${id}/token`);
    },
    async retire(name, hostname, knownID) {
      const tunnel = await findTunnel(name);
      const id = knownID || tunnel?.id;
      if (tunnel && tunnel.id !== id) throw new Error("The managed tunnel identity changed.");
      if (tunnel && !["down", "inactive"].includes(tunnel.status)) return false;
      const record = await findDNS(hostname);
      if (record && (!id || !ownedDNS(record, id)))
        throw new Error("The managed install hostname changed.");
      if (record) await request(`${dns}/${record.id}`, { method: "DELETE", missing: true });
      if (tunnel) await request(`${tunnels}/${id}`, { method: "DELETE", missing: true });
      return true;
    },
  };
}
