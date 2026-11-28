export const MANAGED_DELIVERY_PROVIDER = "cloudflare-managed-tunnel";
export const MANAGED_DELIVERY_PORT = 47219;
export const MANAGED_DELIVERY_UNAVAILABLE = "SWIFT_SIM_MANAGED_DELIVERY_UNAVAILABLE";
export const MANAGED_DELIVERY_RETRY =
  "The signed build is saved. Swift Sim will retry its install connection.";

export function httpsOrigin(value) {
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
    )
      return url.origin;
  } catch {}
  return "";
}

export function managedCredential(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function managedTunnelID(value) {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

export function retryAfterSeconds(value, now = Date.now(), fallback = 30) {
  const seconds = /^\d+$/.test(value || "")
    ? Number(value)
    : Math.ceil((Date.parse(value || "") - now) / 1000);
  return Math.min(86_400, Math.max(1, Number.isFinite(seconds) ? seconds : fallback));
}
