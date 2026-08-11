/**
 * Per-connection message handling for AUTHENTICATED sockets.
 *
 * Identity (`ws.userId`, `ws.name`) is set by the server's auth gate from a
 * verified token and is the ONLY source of identity — client-supplied ids are
 * ignored. Clients may only supply preferences (gender, location, radius).
 */
import * as state from "./state.js";
import { redis, K } from "./redis.js";
import { sendToUser, nudgeMatcher } from "./delivery.js";
import { scheduleTick } from "./matcher.js";

function buildProfile(ws, data) {
  const gender = data.gender === "female" ? "female" : "male";
  return {
    id: ws.userId,
    n: ws.name || ws.userId,
    g: gender,
    lat: typeof data.lat === "number" ? data.lat : null,
    lng: typeof data.lng === "number" ? data.lng : null,
    r: state.clampRadius(data.radiusKm),
  };
}

/** End the user's session, notify + remember the partner. Returns partnerId. */
async function endAndNotify(userId, reason) {
  const partnerId = await state.endSession(userId);
  if (partnerId) {
    await state.rememberPair(userId, partnerId);
    await sendToUser(partnerId, "partner_left", { reason });
    await nudgeMatcher(); // freed partner may have a pending reservation
  }
  return partnerId;
}

async function enterQueue(ws, data, leftReason) {
  await endAndNotify(ws.userId, leftReason);
  await state.clearReservationOut(ws.userId);
  const profile = buildProfile(ws, data);
  await state.setPresence(ws.userId, { n: profile.n, g: profile.g, lat: profile.lat, lng: profile.lng, r: profile.r });
  await state.removeFromWaiting(ws.userId);
  await state.addToWaiting(profile);
  await nudgeMatcher();
}

export async function handleMessage(ws, raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return; }
  const userId = ws.userId;

  switch (data.type) {
    case "join_queue":
      await enterQueue(ws, data, "disconnected");
      ws.send(JSON.stringify({ type: "queued" }));
      break;

    case "next":
      await enterQueue(ws, data, "skipped");
      ws.send(JSON.stringify({ type: "queued" }));
      break;

    case "like": {
      const res = await redis.registerLike(K.session(userId));
      const [status, partnerId] = Array.isArray(res) ? res : ["none", ""];
      if (status === "mutual") {
        await sendToUser(userId, "mutual_like", { myUsionUserId: userId, partnerUsionUserId: partnerId });
        await sendToUser(partnerId, "mutual_like", { myUsionUserId: partnerId, partnerUsionUserId: userId });
      } else if (status === "liked") {
        ws.send(JSON.stringify({ type: "like_sent" }));
        if (partnerId) await sendToUser(partnerId, "partner_liked", {});
      }
      break;
    }

    case "wave": {
      const session = await state.getSession(userId);
      if (session?.partnerId) {
        await sendToUser(session.partnerId, "wave_received", {});
        ws.send(JSON.stringify({ type: "wave_sent" }));
      }
      break;
    }

    case "offer":
    case "answer":
    case "ice_candidate": {
      const session = await state.getSession(userId);
      if (session?.partnerId) await sendToUser(session.partnerId, data.type, { payload: data.payload });
      break;
    }

    case "go_back": {
      const target = await state.getLastPartner(userId);
      if (!target) { ws.send(JSON.stringify({ type: "go_back_failed", reason: "no_previous" })); break; }
      if (!(await state.isOnline(target))) { ws.send(JSON.stringify({ type: "go_back_failed", reason: "offline" })); break; }
      const got = await state.reserve(target, userId);
      if (!got) { ws.send(JSON.stringify({ type: "go_back_failed", reason: "already_reserved" })); break; }
      ws.send(JSON.stringify({ type: "go_back_reserved" }));
      await nudgeMatcher(); // leader fulfils immediately if target is already free
      break;
    }

    case "cancel_go_back":
      await state.clearReservationOut(userId);
      ws.send(JSON.stringify({ type: "go_back_cancelled" }));
      break;

    case "leave":
      await endAndNotify(userId, "disconnected");
      await state.clearReservationOut(userId);
      await state.removeFromWaiting(userId);
      break;

    default:
      break;
  }
  // keep the leader responsive on this instance too
  scheduleTick();
}

/** Full teardown when a socket drops. */
export async function handleDisconnect(userId) {
  await endAndNotify(userId, "disconnected");
  await state.clearReservationOut(userId);
  // Drop any incoming reservation (someone waiting for this user can't reconnect now).
  const reserver = await state.getReserver(userId);
  if (reserver) {
    await sendToUser(reserver, "go_back_failed", { reason: "offline" });
    await state.dropReservation(userId);
  }
  await state.removeFromWaiting(userId);
  await state.clearPresence(userId);
}
