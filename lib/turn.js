/**
 * ICE server config (STUN + TURN) handed to each client AFTER it authenticates.
 *
 * STUN alone fails for users behind symmetric NAT (common on mobile carriers),
 * so a TURN relay is required for reliable video at scale. If a coturn
 * `use-auth-secret` is configured we mint short-lived ephemeral credentials per
 * connection (the TURN REST API scheme); otherwise we fall back to static
 * username/credential, and if no TURN is configured at all we return STUN only.
 */
import crypto from "crypto";

const STUN_URLS = (
  process.env.STUN_URLS ||
  "stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const TURN_URLS = (process.env.TURN_URLS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const TURN_STATIC_AUTH_SECRET = process.env.TURN_STATIC_AUTH_SECRET || "";
const TURN_USERNAME = process.env.TURN_USERNAME || "";
const TURN_CREDENTIAL = process.env.TURN_CREDENTIAL || "";
const TURN_TTL_SECONDS = parseInt(process.env.TURN_TTL_SECONDS || "3600", 10);

export function isTurnConfigured() {
  return (
    TURN_URLS.length > 0 &&
    (Boolean(TURN_STATIC_AUTH_SECRET) || Boolean(TURN_USERNAME && TURN_CREDENTIAL))
  );
}

/** @returns {RTCIceServer[]} fresh ICE config (ephemeral TURN creds if enabled). */
export function buildIceServers() {
  const servers = [];
  if (STUN_URLS.length) servers.push({ urls: STUN_URLS });

  if (TURN_URLS.length) {
    if (TURN_STATIC_AUTH_SECRET) {
      const username = String(Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS);
      const credential = crypto
        .createHmac("sha1", TURN_STATIC_AUTH_SECRET)
        .update(username)
        .digest("base64");
      servers.push({ urls: TURN_URLS, username, credential });
    } else if (TURN_USERNAME && TURN_CREDENTIAL) {
      servers.push({ urls: TURN_URLS, username: TURN_USERNAME, credential: TURN_CREDENTIAL });
    }
  }
  return servers;
}
