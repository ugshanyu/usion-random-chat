/**
 * Redis clients + atomic Lua scripts for the matchmaking server.
 *
 * Two connections: `redis` for normal commands + publishing, `sub` dedicated
 * to pub/sub (ioredis requires a separate connection once it enters subscriber
 * mode). All state mutations that must be race-free across instances go through
 * the Lua scripts defined here so two instances can never double-match or
 * double-tear-down a session.
 */
import Redis from "ioredis";

const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";

const opts = {
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  // Railway private DNS can resolve to IPv4 or IPv6. Let Node select either
  // family instead of ioredis forcing IPv4, which fails on older environments.
  family: 0,
  // Railway/managed Redis over TLS uses rediss:// which ioredis honours via the URL.
};

export const redis = new Redis(REDIS_URL, opts);
export const sub = new Redis(REDIS_URL, opts);

redis.on("error", (e) => console.error("[redis] error:", e.message));
sub.on("error", (e) => console.error("[redis:sub] error:", e.message));

// ─── Key helpers ────────────────────────────────────────────────────
export const K = {
  waiting: "rc:waiting", // HASH userId -> profile json
  session: (id) => `rc:session:${id}`, // STRING json {partnerId, partnerName, liked}
  presence: (id) => `rc:presence:${id}`, // STRING json {i,n,g,lat,lng,r}
  reservation: (target) => `rc:reservation:${target}`, // STRING reserverId
  reservationOut: (reserver) => `rc:reservation_out:${reserver}`, // STRING targetId
  reservations: "rc:reservations", // SET of targetIds with a pending reservation
  lastPartner: (id) => `rc:lastpartner:${id}`, // STRING partnerId
  matcherLock: "rc:matcher:lock",
  userChannel: (id) => `rc:user:${id}`,
  nudgeChannel: "rc:nudge",
};

export const SESSION_TTL = 6 * 60 * 60; // seconds — disconnect cleans up sooner
export const PRESENCE_TTL = 30; // seconds — refreshed by heartbeat (~10s)
export const RESERVATION_TTL = 5 * 60; // seconds

// ─── Atomic scripts ─────────────────────────────────────────────────

// Pair two still-waiting users and create both their sessions in one shot.
// Returns 1 if claimed, 0 if either was already taken by another instance.
redis.defineCommand("claimPair", {
  numberOfKeys: 3,
  lua: `
    local waiting, sA, sB = KEYS[1], KEYS[2], KEYS[3]
    if redis.call('HEXISTS', waiting, ARGV[1]) == 1 and redis.call('HEXISTS', waiting, ARGV[2]) == 1 then
      redis.call('HDEL', waiting, ARGV[1])
      redis.call('HDEL', waiting, ARGV[2])
      redis.call('SET', sA, ARGV[4], 'EX', tonumber(ARGV[3]))
      redis.call('SET', sB, ARGV[5], 'EX', tonumber(ARGV[3]))
      return 1
    end
    return 0
  `,
});

// End a user's session and the partner's mirror. Returns partnerId ('' if none).
redis.defineCommand("endSession", {
  numberOfKeys: 1,
  lua: `
    local v = redis.call('GET', KEYS[1])
    if not v then return '' end
    local ok, obj = pcall(cjson.decode, v)
    local partnerId = ''
    if ok and obj.partnerId then partnerId = obj.partnerId end
    redis.call('DEL', KEYS[1])
    if partnerId ~= '' then redis.call('DEL', 'rc:session:' .. partnerId) end
    return partnerId
  `,
});

// Mark my like; report mutual/liked/none + partnerId. Atomic so simultaneous
// likes from both partners can't both miss the mutual.
redis.defineCommand("registerLike", {
  numberOfKeys: 1,
  lua: `
    local v = redis.call('GET', KEYS[1])
    if not v then return {'none',''} end
    local ok, obj = pcall(cjson.decode, v)
    if not ok then return {'none',''} end
    local partnerId = obj.partnerId or ''
    obj.liked = true
    redis.call('SET', KEYS[1], cjson.encode(obj), 'KEEPTTL')
    if partnerId == '' then return {'liked',''} end
    local pv = redis.call('GET', 'rc:session:' .. partnerId)
    if pv then
      local pok, pobj = pcall(cjson.decode, pv)
      if pok and pobj.liked == true then return {'mutual', partnerId} end
    end
    return {'liked', partnerId}
  `,
});

// Stake a reservation on target's next slot. Returns 'ok' | 'taken'.
redis.defineCommand("reserve", {
  numberOfKeys: 2,
  lua: `
    local cur = redis.call('GET', KEYS[1])
    if cur and cur ~= ARGV[1] then return 'taken' end
    redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
    redis.call('SET', KEYS[2], ARGV[3], 'EX', tonumber(ARGV[2]))
    return 'ok'
  `,
});

// Drop a reservation the given reserver made. Returns the targetId ('' if none).
redis.defineCommand("clearReservationOut", {
  numberOfKeys: 1,
  lua: `
    local target = redis.call('GET', KEYS[1])
    if not target then return '' end
    redis.call('DEL', KEYS[1])
    redis.call('DEL', 'rc:reservation:' .. target)
    return target
  `,
});

// Fulfil a reservation: only if both sides are free and the reservation still
// belongs to the reserver. Creates both sessions + clears reservation. Returns 1/0.
redis.defineCommand("reconnectClaim", {
  numberOfKeys: 4,
  lua: `
    local sTarget, sReserver, resKey, outKey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
    if redis.call('EXISTS', sTarget) == 1 or redis.call('EXISTS', sReserver) == 1 then return 0 end
    if redis.call('GET', resKey) ~= ARGV[1] then return 0 end
    redis.call('SET', sTarget, ARGV[3], 'EX', tonumber(ARGV[2]))
    redis.call('SET', sReserver, ARGV[4], 'EX', tonumber(ARGV[2]))
    redis.call('DEL', resKey)
    redis.call('DEL', outKey)
    return 1
  `,
});

export async function closeRedis() {
  try { await redis.quit(); } catch {}
  try { await sub.quit(); } catch {}
}
