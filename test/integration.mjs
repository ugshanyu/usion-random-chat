/**
 * Self-contained integration test for the random-chat matchmaking server.
 *
 * Spins up: a throwaway Redis, a mock /iframe/verify-token backend, and TWO
 * server instances sharing that Redis. Then drives real WebSocket clients to
 * assert: auth is enforced, identity comes from the token (spoofing ignored),
 * matching + signaling relay work ACROSS instances, mutual-like, and the paid
 * "Go Back" reconnect.
 *
 * Run: node test/integration.mjs   (needs redis-server on PATH)
 * Exit 0 = pass, 1 = fail.
 */
import { spawn } from "child_process";
import { createServer } from "http";
import { WebSocket } from "ws";
import net from "net";

const REDIS_PORT = 6399;
const REDIS_URL = `redis://127.0.0.1:${REDIS_PORT}`;
const INST1_PORT = 3401;
const INST2_PORT = 3402;

let passed = 0, failed = 0;
const procs = [];

function check(cond, label) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}`); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitForPort(port, timeoutMs = 8000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = net.connect(port, "127.0.0.1");
      s.on("connect", () => { s.destroy(); resolve(); });
      s.on("error", () => {
        s.destroy();
        if (Date.now() - start > timeoutMs) reject(new Error(`port ${port} not up`));
        else setTimeout(tryOnce, 150);
      });
    };
    tryOnce();
  });
}

// ─── Mock verify-token backend ──────────────────────────────────────
// Token format: "tok:<userId>:<name>". Anything else → 401.
function startMockBackend() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/iframe/verify-token") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          let token = "";
          try { token = JSON.parse(body).token || ""; } catch {}
          const m = /^tok:([^:]+):(.+)$/.exec(token);
          if (!m) { res.writeHead(401); res.end(); return; }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ user_id: m[1], name: m[2], avatar: null }));
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    server.listen(0, () => resolve(server));
  });
}

// ─── WS test client ─────────────────────────────────────────────────
class Client {
  constructor(port) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    this.queue = [];
    this.waiters = [];
    this.ws.on("message", (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      const w = this.waiters.find((x) => x.type === m.type);
      if (w) { this.waiters = this.waiters.filter((x) => x !== w); clearTimeout(w.timer); w.resolve(m); }
      else this.queue.push(m);
    });
  }
  open() { return new Promise((r, j) => { this.ws.on("open", r); this.ws.on("error", j); }); }
  send(type, data = {}) { this.ws.send(JSON.stringify({ type, ...data })); }
  waitFor(type, timeoutMs = 5000) {
    const found = this.queue.find((m) => m.type === type);
    if (found) { this.queue = this.queue.filter((m) => m !== found); return Promise.resolve(found); }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x.resolve !== resolve);
        reject(new Error(`timeout waiting for "${type}"`));
      }, timeoutMs);
      this.waiters.push({ type, resolve, timer });
    });
  }
  async auth(userId, name) { this.send("auth", { token: `tok:${userId}:${name}` }); return this.waitFor("authed"); }
  close() { try { this.ws.close(); } catch {} }
}

async function main() {
  // 1) Redis
  const redis = spawn("redis-server", ["--port", String(REDIS_PORT), "--save", "", "--appendonly", "no"], { stdio: "ignore" });
  procs.push(redis);
  await waitForPort(REDIS_PORT);

  // 2) Mock backend
  const backend = await startMockBackend();
  const backendUrl = `http://127.0.0.1:${backend.address().port}`;

  // 3) Two instances sharing Redis
  const env = {
    ...process.env,
    REDIS_URL,
    BACKEND_URL: backendUrl,
    SERVICE_ID: "meet-new-people-5332ad3c",
  };
  for (const [port, id] of [[INST1_PORT, "inst-1"], [INST2_PORT, "inst-2"]]) {
    const p = spawn("node", ["test/instance.mjs"], { env: { ...env, PORT: String(port), INSTANCE_ID: id }, stdio: ["ignore", "inherit", "inherit"] });
    procs.push(p);
  }
  await waitForPort(INST1_PORT);
  await waitForPort(INST2_PORT);
  await sleep(800); // let a leader win the lock

  // ── Auth enforcement ──
  console.log("\n[auth]");
  const bad = new Client(INST1_PORT); await bad.open();
  bad.send("auth", { token: "garbage" });
  const ae = await bad.waitFor("auth_error").catch(() => null);
  check(ae?.reason === "invalid_token", "bad token rejected with auth_error");
  bad.close();

  const noauth = new Client(INST1_PORT); await noauth.open();
  noauth.send("join_queue", { gender: "male", lat: 47.91, lng: 106.91, radiusKm: 10 });
  const got = await noauth.waitFor("queued", 1000).catch(() => null);
  check(got === null, "join before auth is ignored (no queued)");
  noauth.close();

  // ── Cross-instance matching + spoof-resistance ──
  console.log("\n[matching across instances]");
  const a = new Client(INST1_PORT); await a.open(); await a.auth("alice", "Alice");
  const b = new Client(INST2_PORT); await b.open(); await b.auth("bob", "Bob");
  await a.waitFor("config"); await b.waitFor("config");
  // Alice spoofs identity fields — server must ignore them.
  a.send("join_queue", { gender: "female", lat: 47.91, lng: 106.91, radiusKm: 15, usionUserId: "victim", name: "NotAlice" });
  b.send("join_queue", { gender: "male", lat: 47.92, lng: 106.92, radiusKm: 15 });
  const am = await a.waitFor("matched");
  const bm = await b.waitFor("matched");
  check(am.partner.identity === "bob", "Alice (inst1) matched with Bob across instances");
  check(bm.partner.identity === "alice", "Bob (inst2) matched with Alice; spoofed id ignored");
  check(typeof am.partner.distanceKm === "number", "distance computed");

  // ── Signaling relay across instances ──
  console.log("\n[signaling relay]");
  a.send("offer", { payload: { sdp: "x", type: "offer" } });
  const off = await b.waitFor("offer");
  check(off.payload?.sdp === "x", "offer relayed inst1 → inst2");
  b.send("ice_candidate", { payload: { candidate: "c1" } });
  const ice = await a.waitFor("ice_candidate");
  check(ice.payload?.candidate === "c1", "ice_candidate relayed inst2 → inst1");

  // ── Mutual like with verified ids ──
  console.log("\n[mutual like]");
  a.send("like");
  const bl = await b.waitFor("partner_liked");
  check(!!bl, "partner_liked delivered to Bob");
  b.send("like");
  const aMut = await a.waitFor("mutual_like");
  const bMut = await b.waitFor("mutual_like");
  check(aMut.partnerUsionUserId === "bob" && aMut.myUsionUserId === "alice", "Alice mutual_like carries verified ids");
  check(bMut.partnerUsionUserId === "alice" && bMut.myUsionUserId === "bob", "Bob mutual_like carries verified ids");

  // ── Paid "Go Back" reconnect ──
  console.log("\n[go_back reconnect]");
  // Alice presses Next: leaves Bob (still online), re-queues. Bob then reserves Alice.
  a.send("next", { gender: "female", lat: 47.91, lng: 106.91, radiusKm: 15 });
  const bLeft = await b.waitFor("partner_left");
  check(bLeft.reason === "skipped", "Bob notified partner_left(skipped) when Alice hits Next");
  b.send("go_back");
  const reserved = await b.waitFor("go_back_reserved").catch(() => null);
  // Alice is free/online, so the leader should fulfil quickly → both get matched(reconnected).
  const aRe = await a.waitFor("matched", 6000);
  const bRe = await b.waitFor("matched", 6000);
  check(!!reserved, "Bob got go_back_reserved");
  check(aRe.reconnected === true && aRe.partner.identity === "bob", "Alice reconnected to Bob");
  check(bRe.reconnected === true && bRe.partner.identity === "alice", "Bob reconnected to Alice");

  a.close(); b.close();
  await sleep(200);
}

main()
  .catch((e) => { failed++; console.error("FATAL:", e.message); })
  .finally(async () => {
    for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
    console.log(`\n${failed === 0 ? "PASS" : "FAIL"} — ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
