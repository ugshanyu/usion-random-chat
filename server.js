/**
 * Random Chat ("Meet New People") matchmaking server.
 *
 * Stateless + horizontally scalable: all shared state lives in Redis and any
 * instance can serve any user (peer delivery is routed via Redis pub/sub, so no
 * sticky sessions are needed). Every socket must authenticate with a verified
 * Usion iframe token before it can do anything — identity is never taken from
 * the client. The WS wiring lives in lib/ws.js so the test harness runs the
 * same code path.
 */
import { createServer } from "http";
import next from "next";

import { startMatchmaking, attachWebSocket } from "./lib/ws.js";
import { redis } from "./lib/redis.js";
import { BACKEND_URL, SERVICE_ID } from "./lib/auth.js";
import { isTurnConfigured } from "./lib/turn.js";

const dev = process.env.NODE_ENV !== "production";
const port = parseInt(process.env.PORT || "3009", 10);

const app = next({ dev, port });
const handle = app.getRequestHandler();

app.prepare().then(() => {
  startMatchmaking();

  const server = createServer(async (req, res) => {
    if (req.url === "/healthz") {
      let redisOk = false;
      try { redisOk = (await redis.ping()) === "PONG"; } catch {}
      const health = {
        status: redisOk ? "ok" : "degraded",
        redis: redisOk,
        turn: isTurnConfigured(),
        serviceId: SERVICE_ID,
        backend: BACKEND_URL,
      };
      res.writeHead(redisOk ? 200 : 503, { "Content-Type": "application/json" });
      res.end(JSON.stringify(health));
      return;
    }
    handle(req, res);
  });

  attachWebSocket(server);

  server.listen(port, () => {
    console.log(`> Random Chat ready on http://localhost:${port}`);
    console.log(`> WebSocket at ws://localhost:${port}/ws (auth required)`);
  });
});
