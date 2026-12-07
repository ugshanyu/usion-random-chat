/**
 * Identity verification.
 *
 * The matchmaking server NEVER trusts a client-supplied user id. On connect the
 * client sends the iframe-scoped token the Usion host minted for it; we hand
 * that to the backend's /iframe/verify-token endpoint, which validates the
 * signature + purpose + service scope and returns the real user profile.
 *
 * No secrets live in this service — verification is delegated to the backend
 * that issued the token.
 */
const DEFAULT_BACKEND_URL =
  process.env.NODE_ENV === "production"
    ? "https://mobile.mongolai.mn"
    : "http://127.0.0.1:8089";

export const BACKEND_URL = (process.env.BACKEND_URL || DEFAULT_BACKEND_URL).replace(/\/$/, "");
export const SERVICE_ID = process.env.SERVICE_ID || "meet-new-people-5332ad3c";
const VERIFY_TIMEOUT_MS = 8000;

/**
 * @returns {Promise<{userId:string,name:string|null,avatar:string|null}|null>}
 *          the verified identity, or null if the token is invalid/unreachable.
 */
export async function verifyToken(token) {
  if (!token || typeof token !== "string") return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
  try {
    const res = await fetch(`${BACKEND_URL}/iframe/verify-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, expected_service_id: SERVICE_ID }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !data.user_id) return null;
    return { userId: data.user_id, name: data.name || null, avatar: data.avatar || null };
  } catch (e) {
    console.error("[auth] verify-token failed:", e?.message || e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
