/**
 * Redis-backed state: presence, the waiting pool, reservations and last-partner
 * records. This is the single source of truth shared by every server instance,
 * so state survives restarts and any instance can serve any user.
 */
import { redis, K, SESSION_TTL, PRESENCE_TTL, RESERVATION_TTL } from "./redis.js";

const INSTANCE_ID = process.env.INSTANCE_ID || `inst-${Math.random().toString(36).slice(2, 10)}`;
export { INSTANCE_ID };

// ─── Presence (online + routing profile) ────────────────────────────
// Value: {i:instanceId, n:name, g:gender, lat, lng, r:radiusKm}

export async function setPresence(userId, profile) {
  await redis.set(K.presence(userId), JSON.stringify({ i: INSTANCE_ID, ...profile }), "EX", PRESENCE_TTL);
}

export async function refreshPresence(userIds) {
  if (!userIds.length) return;
  const pipe = redis.pipeline();
  for (const id of userIds) pipe.expire(K.presence(id), PRESENCE_TTL);
  await pipe.exec();
}

export async function getPresence(userId) {
  const v = await redis.get(K.presence(userId));
  if (!v) return null;
  try { return JSON.parse(v); } catch { return null; }
}

export async function clearPresence(userId) {
  await redis.del(K.presence(userId));
}

export async function isOnline(userId) {
  return (await redis.exists(K.presence(userId))) === 1;
}

// ─── Waiting pool ───────────────────────────────────────────────────
// Hash field userId -> {id, n:name, g:gender, lat, lng, r:radius, ts}

export async function addToWaiting(entry) {
  await redis.hset(K.waiting, entry.id, JSON.stringify({ ...entry, ts: Date.now() }));
}

export async function removeFromWaiting(userId) {
  await redis.hdel(K.waiting, userId);
}

export async function getWaitingEntries() {
  const all = await redis.hgetall(K.waiting);
  const out = [];
  for (const [id, json] of Object.entries(all)) {
    try {
      const e = JSON.parse(json);
      e.id = id;
      out.push(e);
    } catch {
      await redis.hdel(K.waiting, id); // drop corrupt entries
    }
  }
  return out;
}

// ─── Sessions ───────────────────────────────────────────────────────

export async function getSession(userId) {
  const v = await redis.get(K.session(userId));
  if (!v) return null;
  try { return JSON.parse(v); } catch { return null; }
}

export async function hasSession(userId) {
  return (await redis.exists(K.session(userId))) === 1;
}

/** End a user's session; returns the partnerId ('' if none). */
export async function endSession(userId) {
  return (await redis.endSession(K.session(userId))) || "";
}

// ─── Reservations (paid "Go Back") ──────────────────────────────────

export async function reserve(targetId, reserverId) {
  const r = await redis.reserve(
    K.reservation(targetId),
    K.reservationOut(reserverId),
    reserverId,
    RESERVATION_TTL,
    targetId
  );
  if (r === "ok") {
    await redis.sadd(K.reservations, targetId);
    return true;
  }
  return false; // 'taken'
}

export async function clearReservationOut(reserverId) {
  const target = await redis.clearReservationOut(K.reservationOut(reserverId));
  if (target) await redis.srem(K.reservations, target);
  return target;
}

export async function getReservationTargets() {
  return redis.smembers(K.reservations);
}

export async function getReserver(targetId) {
  return redis.get(K.reservation(targetId));
}

export async function dropReservation(targetId) {
  const reserver = await redis.get(K.reservation(targetId));
  const pipe = redis.pipeline();
  pipe.del(K.reservation(targetId));
  if (reserver) pipe.del(K.reservationOut(reserver));
  pipe.srem(K.reservations, targetId);
  await pipe.exec();
}

// ─── Last partner ───────────────────────────────────────────────────

export async function rememberPair(aId, bId) {
  if (!aId || !bId) return;
  const pipe = redis.pipeline();
  pipe.set(K.lastPartner(aId), bId, "EX", RESERVATION_TTL);
  pipe.set(K.lastPartner(bId), aId, "EX", RESERVATION_TTL);
  await pipe.exec();
}

export async function getLastPartner(userId) {
  return redis.get(K.lastPartner(userId));
}

// ─── Geo ────────────────────────────────────────────────────────────

export function distanceKm(a, b) {
  if (!a || !b || typeof a.lat !== "number" || typeof a.lng !== "number" ||
      typeof b.lat !== "number" || typeof b.lng !== "number") {
    return Infinity;
  }
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

export function lookingFor(gender) {
  return gender === "male" ? "female" : "male";
}

export function clampRadius(r) {
  const n = Number(r);
  if (!Number.isFinite(n)) return 10;
  return Math.max(3, Math.min(30, Math.round(n)));
}

export { SESSION_TTL };
