/**
 * WebSocket wiring: the auth gate + connection lifecycle, shared by the real
 * server (server.js, behind Next) and the integration test harness. Keeping
 * this here means both run the exact same code path.
 */
import { WebSocketServer } from "ws";

import { verifyToken } from "./auth.js";
import { buildIceServers } from "./turn.js";
import { setPresence, refreshPresence } from "./state.js";
import {
  initDelivery, registerLocal, unregisterLocal, getLocalSocket, localUserIds,
} from "./delivery.js";
import { startMatcher, scheduleTick } from "./matcher.js";
import { handleMessage, handleDisconnect } from "./handlers.js";

const AUTH_TIMEOUT_MS = 8000;
const HEARTBEAT_MS = 10_000;
const SOCKET_PING_MS = 25_000;

function send(ws, type, data = {}) {
  if (ws.readyState === 1) ws.send(JSON.stringify({ type, ...data }));
}

async function authenticate(ws, raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return; }
  if (data.type !== "auth") return; // ignore everything until authed
  const identity = await verifyToken(data.token);
  if (!identity) {
    send(ws, "auth_error", { reason: "invalid_token" });
    try { ws.close(4001, "auth failed"); } catch {}
    return;
  }
  ws.userId = identity.userId;
  ws.name = identity.name || identity.userId;
  ws.isAuthed = true;
  clearTimeout(ws._authTimer);

  await registerLocal(ws.userId, ws);
  await setPresence(ws.userId, { n: ws.name });
  send(ws, "authed", { userId: ws.userId, name: ws.name });
  send(ws, "config", { iceServers: buildIceServers() });
}

/** Start delivery + the leader matcher. Call once per process. */
export function startMatchmaking() {
  initDelivery({
    onNudge: () => scheduleTick(),
    onKickUser: (userId) => {
      const ws = getLocalSocket(userId);
      if (ws) { ws.kicked = true; try { ws.close(4002, "replaced"); } catch {} }
    },
  });
  startMatcher();
}

/** Attach the /ws WebSocket endpoint to an existing http.Server. */
export function attachWebSocket(server) {
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname !== "/ws") { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws) => {
    ws.isAuthed = false;
    ws.isAlive = true;
    ws.userId = null;
    ws.kicked = false;
    ws._authTimer = setTimeout(() => {
      if (!ws.isAuthed) { send(ws, "auth_error", { reason: "timeout" }); try { ws.close(4001); } catch {} }
    }, AUTH_TIMEOUT_MS);
    ws.on("pong", () => { ws.isAlive = true; });

    ws.on("message", async (raw) => {
      const text = raw.toString();
      if (!ws.isAuthed) { await authenticate(ws, text); return; }
      try { await handleMessage(ws, text); } catch (e) { console.error("[ws] handler error:", e.message); }
    });

    const onGone = async () => {
      if (ws._gone) return;
      ws._gone = true;
      clearTimeout(ws._authTimer);
      if (!ws.userId) return;
      await unregisterLocal(ws.userId, ws);
      if (!ws.kicked) {
        try { await handleDisconnect(ws.userId); } catch (e) { console.error("[ws] disconnect error:", e.message); }
      }
    };
    ws.on("close", onGone);
    ws.on("error", onGone);
  });

  const hb = setInterval(() => { refreshPresence(localUserIds()).catch(() => {}); }, HEARTBEAT_MS);
  const ping = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        try { ws.terminate(); } catch {}
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, SOCKET_PING_MS);
  return () => { clearInterval(hb); clearInterval(ping); };
}
