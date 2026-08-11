/**
 * Cross-instance message delivery.
 *
 * A matched pair may be connected to two different server instances, so we can't
 * just write to a local socket. Each instance subscribes to `rc:user:{id}` for
 * every user it currently holds; to send to a user we deliver locally if they're
 * here, otherwise we PUBLISH to their channel and whichever instance owns the
 * socket delivers it. A `__kick` control message evicts a stale duplicate
 * connection on another instance.
 */
import { redis, sub, K } from "./redis.js";

const localSockets = new Map(); // userId -> ws (only sockets owned by THIS instance)
let onKick = null; // (userId) => void, set by server to clean up its connection

export function initDelivery({ onNudge, onKickUser }) {
  onKick = onKickUser;
  sub.subscribe(K.nudgeChannel).catch((e) => console.error("[delivery] nudge subscribe:", e.message));
  sub.on("message", (channel, message) => {
    if (channel === K.nudgeChannel) {
      if (onNudge) onNudge();
      return;
    }
    const userId = channel.startsWith("rc:user:") ? channel.slice("rc:user:".length) : null;
    if (!userId) return;
    let payload;
    try { payload = JSON.parse(message); } catch { return; }
    if (payload && payload.__kick) {
      if (onKick) onKick(userId);
      return;
    }
    writeLocal(userId, message);
  });
}

function writeLocal(userId, rawJson) {
  const ws = localSockets.get(userId);
  if (ws && ws.readyState === 1) ws.send(rawJson);
}

export async function registerLocal(userId, ws) {
  // Evict any duplicate connection for this user, locally and on other instances.
  const existing = localSockets.get(userId);
  if (existing && existing !== ws && existing.readyState === 1) {
    existing.kicked = true; // soft close — don't tear down the new owner's state
    try { existing.close(4002, "replaced"); } catch {}
  }
  await redis.publish(K.userChannel(userId), JSON.stringify({ __kick: true }));
  localSockets.set(userId, ws);
  await sub.subscribe(K.userChannel(userId));
}

export async function unregisterLocal(userId, ws) {
  // Only release if we still own this exact socket (avoids races with a replace).
  if (localSockets.get(userId) === ws) {
    localSockets.delete(userId);
    await sub.unsubscribe(K.userChannel(userId)).catch(() => {});
  }
}

export function getLocalSocket(userId) {
  return localSockets.get(userId);
}

export function localUserIds() {
  return [...localSockets.keys()];
}

/** Deliver a message to a user wherever they are (local fast-path or pub/sub). */
export async function sendToUser(userId, type, data = {}) {
  const raw = JSON.stringify({ type, ...data });
  const ws = localSockets.get(userId);
  if (ws && ws.readyState === 1) {
    ws.send(raw);
    return;
  }
  await redis.publish(K.userChannel(userId), raw);
}

/** Wake the leader's match loop immediately instead of waiting for the next tick. */
export async function nudgeMatcher() {
  await redis.publish(K.nudgeChannel, "1");
}
