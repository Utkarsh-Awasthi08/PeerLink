# PeerLink

Browser-to-browser file sharing using Next.js, Spring Boot, WebRTC and Redis signaling.

Production frontend: https://p2p-peer-link.vercel.app
Production backend: https://peerlink-backend-fl6p.onrender.com

## Transfer behavior

The receiver sees a validated manifest and chooses files individually or through a
sequential download queue. Files have stable random transfer IDs for the sender tab's
lifetime. The v3 data protocol acknowledges one 64 KiB chunk at a time after a successful
disk write, flush and checkpoint. Sender completion requires the receiver's verified
completion acknowledgement.

The sender announces the file size and a bounded-memory SHA-256 chain checksum before
sending bytes. The receiver checks size, checksum and the staged bytes on disk before
exporting the result. EOF alone never signifies success.

Disk downloads use a dedicated OPFS worker. The receiver can resume from a flushed,
verified checkpoint after a network interruption or receiver reload, while the sender
tab and staged source remain available. Cancel discards the active partial; temporary
connection loss preserves it. A saved folder is used only after verification.
Browsers without OPFS support default to a 32 MiB RAM limit. If disk storage cannot
open (for example in Safari Private Browsing), the receiver gets a clear error. For
files up to 64 MiB, an explicit "Download this file in memory" action is available.
It does not resume after interruption or reload. No OPFS error silently switches to RAM;
larger files require working disk storage in a regular browser window.

See [TESTING.md](TESTING.md) for written tests, browser checks and limitations.

## Rooms and recovery

Invite codes are 10 Crockford Base32 characters (50 bits of randomness); internal transfer IDs remain 128-bit hexadecimal values. Each WebSocket is bound to its room and role;
only registered members can negotiate or evict the receiver. Redis uses atomic owner
checks for claim release, renewal and eviction. Exact origin checks and signaling/
join rate limits restrict abuse. File names, counts, sizes, IDs and destination collisions
are checked before files are offered or written.

A live signaling socket sends a heartbeat every 30 seconds. Each heartbeat renews only
its own Redis lease (15-minute safety TTL). There is no absolute five-minute expiry:
the backend closes sockets after three minutes without activity. Closing a live sender
releases its room; browser suspension can expire it. Network reconnection makes up to
four attempts with 1, 2, 4 and 8-second delays. Lost Pub/Sub messages are recovered by a
fresh bounded negotiation, not replayed blindly.

Redis subscription startup runs independently of HTTP startup and retries every ten
seconds. /live only checks HTTP liveness; /ready (also /health) checks a recent
background Redis PING and the signaling subscription, and returns 503 while draining.
Redis connect timeout defaults to thirty seconds and command timeout to ten;
environment overrides are supported. Concurrent connection and signaling rate limits
are shared across instances with Redis; additional local limits protect each process.
See [OPERATIONS.md](OPERATIONS.md) for exact limits, proxy verification, metrics,
alerts, deployment and graceful shutdown.

## Local development

Backend: Java 17 and Maven. Supply a local Redis:
```bash
export REDIS_URL=redis://localhost:6379
cd file_sharer_backend
mvn spring-boot:run
```

Frontend: install the package-lock dependencies, then create an ignored .env.local:
```env
NEXT_PUBLIC_APP_URL=http://localhost:3000
NEXT_PUBLIC_WS_URL=ws://localhost:8080/signaling
```
Run `npm run dev` inside file_sharer_frontend.

## Production settings

Render backend environment:
- REDIS_URL: the rotated Redis TLS connection URL (never commit it).
- PEERLINK_ALLOWED_ORIGINS=https://p2p-peer-link.vercel.app
- PEERLINK_TRUSTED_PROXY_CIDRS: verified immediate/trusted proxy networks only.
  Empty by default; the retired PEERLINK_TRUST_FORWARDED_FOR flag is ignored.
  See OPERATIONS.md before enabling forwarded IPs on Render.
- PEERLINK_METRICS_TOKEN: optional separate server-only metrics bearer token.
- Optional REDIS_CONNECT_TIMEOUT=30s and REDIS_COMMAND_TIMEOUT=10s.
- Health check path: /ready; shutdown delay: 60 seconds.
- Canonical Blueprint: repository-root render.yaml.

Docker activates the prod Spring profile and requires REDIS_URL. Local development
allows localhost frontend origins; production defaults to the exact Vercel origin.

Vercel production environment:
```env
NEXT_PUBLIC_APP_URL=https://p2p-peer-link.vercel.app
NEXT_PUBLIC_WS_URL=wss://peerlink-backend-fl6p.onrender.com/signaling
```
Public values are compiled into the frontend and need a rebuild after changes.

Deploy frontend and backend together and refresh existing tabs. v3 file transfers are
incompatible with earlier file-transfer clients. TURN configuration is unchanged.

WebRTC encrypts the transport; the service does not independently verify the human
identity of each peer. Invites are bearer secrets. The signaling backend handles
connection metadata, not file content. Direct connection availability still depends
on the networks involved and any configured TURN service.

## Intentional stops and reconnects

Sender Disconnect Peer, Kick & New Code and Cancel & Start Over announce departure
over the data channel and signaling path. The sender waits up to 1.5 seconds for the
receiver acknowledgement before teardown. Departure signals bypass pending disk work.
The receiver cancels scheduled retries, clears its download queue and discards the active
partial on an intentional departure. Per-file Cancel leaves the connection usable but
stops the queued downloads and automatic resume until the receiver chooses Get again.

A live data channel clears the negotiation timer. Signaling-only errors do not restart
an open receiver data channel or replace transfer progress with a reconnecting message.
Abrupt process termination or loss of both notification paths can still look like a
network interruption because no intentional departure signal can be delivered.
