# Random Chat — "Meet New People"

Location-based stranger video chat, embedded as a Usion iframe mini-app. WebRTC
for the video; a WebSocket matchmaking server pairs people and relays signalling.

## Architecture (scales horizontally to ~10k+ concurrent)

- **Stateless instances.** All shared state lives in **Redis** (`lib/redis.js`):
  the waiting pool, sessions, reservations, last-partner records and presence.
  Any instance can serve any user, so you can run N replicas behind a plain
  load balancer — **no sticky sessions** needed.
- **Cross-instance delivery via Redis pub/sub** (`lib/delivery.js`). A matched
  pair may be on two different instances; messages are routed to whichever
  instance owns the socket.
- **Leader-elected matcher** (`lib/matcher.js`). Exactly one instance holds a
  Redis lock and runs the match loop, so two instances can never pair the same
  person twice. Leadership fails over automatically via the lock TTL.
- **Durability.** Because state is in Redis, a deploy/restart no longer drops
  in-flight matches or paid "Go Back" reservations.

## Security — identity is verified, never trusted

Every socket must authenticate before it can do anything. The client sends the
short-lived **iframe-scoped token** the Usion host minted for it; the server
verifies it via the backend's `POST /iframe/verify-token` (`lib/auth.js`) and
derives the user id from the result. Clients can only supply *preferences*
(gender, location, radius) — any `userId`/`usionUserId` in a payload is ignored.
No secrets live in this service.

## TURN / video reliability

STUN alone fails behind symmetric NAT (common on mobile carriers). After auth
the server sends an ICE config (`lib/turn.js`) including TURN. Configure a
coturn server and either `TURN_STATIC_AUTH_SECRET` (preferred — ephemeral
per-connection credentials) or static `TURN_USERNAME`/`TURN_CREDENTIAL`.

## Environment

See `.env.example`. Required for production: `REDIS_URL` (shared, `rediss://`
for TLS), `BACKEND_URL`, `TURN_URLS` + a TURN auth secret/credential.
The production registry identity is `meet-new-people-5332ad3c`; `SERVICE_ID`
must use that exact value so iframe-scoped token verification succeeds.

## Tests

```bash
npm test   # needs redis-server on PATH
```

Spins up a throwaway Redis, a mock auth backend, and **two** instances sharing
that Redis, then asserts auth enforcement, spoof-resistance, cross-instance
matching + signalling relay, mutual-like, and the paid reconnect.
