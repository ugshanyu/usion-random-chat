/**
 * A single matchmaking instance for the integration test — same code path as
 * production (lib/ws.js) but without Next. Spawned twice (different ports,
 * shared Redis) to prove horizontal scaling.
 */
import { createServer } from "http";
import { startMatchmaking, attachWebSocket } from "../lib/ws.js";

const port = parseInt(process.env.PORT, 10);

startMatchmaking();
const server = createServer((req, res) => {
  if (req.url === "/healthz") { res.writeHead(200); res.end("ok"); return; }
  res.writeHead(404); res.end();
});
attachWebSocket(server);
server.listen(port, () => {
  console.log(`READY ${process.env.INSTANCE_ID} :${port}`);
});
