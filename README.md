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
Browsers without OPFS support are limited to 32 MiB in RAM. OPFS failures are reported
instead of silently putting large files in memory.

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
seconds. /live only checks HTTP liveness; /ready (also /health) returns 503 until Redis
PING and the signaling subscription both work. Redis connect timeout defaults to thirty
seconds and command timeout to ten; environment overrides are supported.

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
- PEERLINK_TRUST_FORWARDED_FOR=true only for trusted Render ingress.
- Optional REDIS_CONNECT_TIMEOUT=30s and REDIS_COMMAND_TIMEOUT=10s.
- Health check path: /ready.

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
