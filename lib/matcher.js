/**
 * Leader-elected matcher.
 *
 * Exactly one instance holds `rc:matcher:lock` and runs the match loop; the
 * others just serve sockets and enqueue joiners. Centralising session creation
 * on a single leader (with atomic Lua claims as a backstop) means two instances
 * can never pair the same person twice. Leadership fails over automatically via
 * the lock's short TTL.
 */
import { redis, K, SESSION_TTL } from "./redis.js";
import * as state from "./state.js";
import { sendToUser } from "./delivery.js";
import { INSTANCE_ID } from "./state.js";

const LOCK_TTL_MS = 6000;
const RENEW_MS = 2000;
const TICK_MS = 500;

let isLeader = false;
let ticking = false;
let tickQueued = false;

export function startMatcher() {
  setInterval(maintainLeadership, RENEW_MS);
  setInterval(() => scheduleTick(), TICK_MS);
  maintainLeadership();
}

async function maintainLeadership() {
  try {
    if (!isLeader) {
      const ok = await redis.set(K.matcherLock, INSTANCE_ID, "NX", "PX", LOCK_TTL_MS);
      if (ok === "OK") { isLeader = true; console.log(`[matcher] ${INSTANCE_ID} is leader`); }
    } else {
      // Renew only if we still hold it.
      const cur = await redis.get(K.matcherLock);
      if (cur === INSTANCE_ID) await redis.pexpire(K.matcherLock, LOCK_TTL_MS);
      else { isLeader = false; console.log(`[matcher] ${INSTANCE_ID} lost leadership`); }
    }
  } catch (e) {
    console.error("[matcher] leadership error:", e.message);
  }
}

// Called by the leader on its own timer and on a pub/sub nudge from any instance.
export function scheduleTick() {
  if (!isLeader) return;
  if (ticking) { tickQueued = true; return; }
  void runTick();
}

async function runTick() {
  ticking = true;
  try {
    await fulfilReservations();
    await matchWaiting();
  } catch (e) {
    console.error("[matcher] tick error:", e.message);
  } finally {
    ticking = false;
    if (tickQueued) { tickQueued = false; void runTick(); }
  }
}

// ─── Reservation fulfilment (paid "Go Back") ────────────────────────
async function fulfilReservations() {
  const targets = await state.getReservationTargets();
  for (const targetId of targets) {
    const reserverId = await state.getReserver(targetId);
    if (!reserverId) { await redis.srem(K.reservations, targetId); continue; }

    const reserverP = await state.getPresence(reserverId);
    if (!reserverP) { await state.dropReservation(targetId); continue; } // reserver gone
    if (await state.hasSession(reserverId)) { await state.dropReservation(targetId); continue; } // moved on

    const targetP = await state.getPresence(targetId);
    if (!targetP) { // target offline — refund the reserver and drop
      await sendToUser(reserverId, "go_back_failed", { reason: "offline" });
      await state.dropReservation(targetId);
      continue;
    }
    if (await state.hasSession(targetId)) continue; // target still busy — keep waiting

    // Both free + online: create the reconnect match atomically.
    const sReserver = JSON.stringify({ partnerId: targetId, partnerName: targetP.n || targetId, liked: false });
    const sTarget = JSON.stringify({ partnerId: reserverId, partnerName: reserverP.n || reserverId, liked: false });
    const ok = await redis.reconnectClaim(
      K.session(targetId), K.session(reserverId), K.reservation(targetId), K.reservationOut(reserverId),
      reserverId, SESSION_TTL, sTarget, sReserver
    );
    await redis.srem(K.reservations, targetId);
    if (ok === 1) {
      await state.removeFromWaiting(targetId);
      await state.removeFromWaiting(reserverId);
      const dist = round(state.distanceKm(reserverP, targetP));
      await sendMatched(reserverId, "caller", targetId, targetP, dist, true);
      await sendMatched(targetId, "callee", reserverId, reserverP, dist, true);
      console.log(`[matcher] reconnect ${reserverId} <-> ${targetId}`);
    }
  }
}

// ─── Normal matching ────────────────────────────────────────────────
async function matchWaiting() {
  const entries = await state.getWaitingEntries();
  const matched = new Set();
  for (let i = 0; i < entries.length; i++) {
    const a = entries[i];
    if (matched.has(a.id)) continue;
    for (let j = i + 1; j < entries.length; j++) {
      const b = entries[j];
      if (matched.has(b.id)) continue;
      if (state.lookingFor(a.g) !== b.g || state.lookingFor(b.g) !== a.g) continue;
      const dist = state.distanceKm(a, b);
      if (dist > Math.min(a.r, b.r)) continue;

      const sA = JSON.stringify({ partnerId: b.id, partnerName: b.n || b.id, liked: false });
      const sB = JSON.stringify({ partnerId: a.id, partnerName: a.n || a.id, liked: false });
      const ok = await redis.claimPair(K.waiting, K.session(a.id), K.session(b.id), a.id, b.id, SESSION_TTL, sA, sB);
      if (ok === 1) {
        matched.add(a.id); matched.add(b.id);
        const rd = round(dist);
        await sendMatched(a.id, "caller", b.id, b, rd, false);
        await sendMatched(b.id, "callee", a.id, a, rd, false);
        console.log(`[matcher] match ${a.id}(${a.g}) <-> ${b.id}(${b.g}) @ ${rd}km`);
        break;
      }
    }
  }
}

async function sendMatched(toUserId, role, partnerId, partnerProfile, distanceKm, reconnected) {
  await sendToUser(toUserId, "matched", {
    role,
    reconnected,
    partner: {
      name: partnerProfile.n || partnerId,
      identity: partnerId,
      gender: partnerProfile.g,
      hasUsionId: true,
      distanceKm,
    },
  });
}

function round(d) {
  return Number.isFinite(d) ? Math.round(d) : null;
}
