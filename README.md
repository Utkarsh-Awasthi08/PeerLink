# PeerLink

Browser-to-browser file sharing using Next.js, Spring Boot, WebRTC and Redis signaling.

Production frontend: https://p2p-peer-link.vercel.app
Production backend: https://peerlink-backend-fl6p.onrender.com

## Transfer behavior

The receiver sees a validated manifest and chooses files individually or through a
sequential download queue. Files have stable random transfer IDs for the sender tab's
lifetime. The v6 data protocol targets 256 KiB messages and allows up to 16 chunks (4 MiB)
in flight. The sender picks a smaller aligned chunk size if the browser reports a lower
WebRTC message limit (64 KiB if the limit is unknown). Both peers display the selected size. The receiver advertises its window (1–16 chunks) and returns credit
only after a successful write and flush (the RAM path acknowledges after buffering
the bytes). At each 4 MiB checksum boundary or EOF, credit also waits for the
resume checkpoint to be recorded. The sender replaces acknowledged chunks as space
becomes available; it cannot send more than the advertised window. Sender
completion requires the receiver's verified completion acknowledgement.

The sender announces the file size and checksum algorithm, then reads and hashes
one 4 MiB source block at a time as it transfers the same bytes in up to 256 KiB frames.
New transfers do not pre-scan the file. The final SHA-256 chain digest accompanies EOF;
this is a versioned chain over 4 MiB blocks, not the conventional SHA-256 file digest.
Both peers display source read/hash progress separately from transfer progress.
The receiver checks size, checksum and the staged bytes on disk before exporting
the result. EOF alone never signifies success.

Disk downloads use a dedicated OPFS worker. The receiver can resume from a flushed,
verified checkpoint after a network interruption or receiver reload, while the sender
tab and staged source remain available. A resume validates the committed source
prefix before sending more bytes; an interrupted partial checksum block is replayed.
Cancel discards the active partial; temporary
connection loss preserves it. A selected folder is used only after verification; otherwise the verified staged
file is handed to the browser download UI. The browser can still block the save.
Folder uploads are flattened to individual files, and duplicate destination names
within a manifest are rejected. A selected folder can overwrite an existing file
with the same name: use an empty folder when in doubt.
Browsers without OPFS support default to a 32 MiB RAM limit. If disk storage cannot
open (for example in Safari Private Browsing), the receiver gets a clear error. For
files up to 64 MiB, an explicit "Download this file in memory" action is available.
It does not resume after interruption or reload. No OPFS error silently switches to RAM;
larger files require working disk storage in a regular browser window.

There is no guarantee of unlimited size, zero RAM usage or a particular transfer
speed. Disk mode keeps application buffers bounded but needs adequate browser quota,
disk space (potentially both staging and the final copy), and cooperation from the
browser/OS. Background suspension, storage eviction, a sender reload or a new invite
can prevent resumption. RAM mode holds the file in memory, plus browser overhead.

## Current transfer and room limits

These values describe the code, not benchmark results or capacity guarantees.

| Setting | Current behavior |
| --- | --- |
| Transfer protocol | v6, up to 256 KiB messages; receiver advertises 1–16 chunks (default 16, up to 4 MiB unacknowledged file bytes). Smaller supported messages reduce the window proportionally. Sliding window enforces credit independently of WebRTC buffers. |
| Checksum and source reads | 4 MiB blocks; one source block is read and hashed at a time, with a bounded receiver hash block. Native Web Crypto SHA-256 chain; final digest sent at EOF. |
| Application receive queue | Up to 4 MiB / 16 binary frames by default, plus at most 192 KiB estimated / 64 control frames. Individual binary frames limited to the selected size (up to 256 KiB) and text to 66 KiB estimated (two bytes per code unit). These are application queues, not total browser RAM. |
| Manifest | Up to 2,000 entries and 30,000 serialized characters, whichever is reached first; names up to 180 code units before normalization |
| Memory downloads | 32 MiB default when OPFS API is absent; explicit fallback up to 64 MiB for eligible storage-open errors |
| Storage/ACK/idle deadlines | 30 seconds per bounded operation or receive inactivity, excluding sender pause; source checksum progress reports at the start, first new block, about every 0.5 seconds when hashing advances, and completion |
| Final verification/export | Outer receiver finalization and sender completion ACK each have a 30-second deadline; selected-folder pipe has a separate 120-second internal timeout, **not** a 120-second end-to-end guarantee |
| Partial checkpoints | v6 checkpoints at 4 MiB boundaries or EOF; eligible for resume for 24 hours; browser storage eviction may remove them earlier |
| Signaling join / negotiation | 20 seconds / 30 seconds per negotiation stage; TURN credential wait up to 6 seconds |
| TURN credential lifetime | 6 hours by default (configurable up to 6 hours); new credentials on renegotiation |
| Reconnect attempts | Four retries, after 1, 2, 4, 8 seconds; manual retry resets the budget |
| Signaling heartbeat / server idle | 30 seconds / 180 seconds of inactivity |
| Redis connection / room lease TTL | 210 seconds / 900 seconds; refreshed by activity, not absolute session duration |
| Per-file cancellation | Stop writing and drain outstanding messages until ordered cancel acknowledgement (30-second deadline); if unconfirmed, close the channel and offer manual retry |
| Intentional disconnect acknowledgment | Up to 1.5 seconds |

See [TESTING.md](TESTING.md) for written tests, browser checks and limitations.

## Frontend architecture

The React hook is a thin adapter to a session controller. Modules under
`file_sharer_frontend/src/lib/peer/` isolate responsibilities:

| Module | Responsibility |
| --- | --- |
| `controller.ts` | Room lifecycle, reconnect policy and explicit disconnect |
| `signaling.ts` | WebSocket messages, heartbeat, negotiation deadlines and temporary TURN credentials |
| `turn.ts` | Validate the temporary Cloudflare ICE server list |
| `webrtc.ts` | Peer connection, ICE candidates and data-channel negotiation |
| `transferSession.ts` | File manifests, transfer lifecycle, progress, cancellation and resume |
| `destination.ts`, `browserDownload.ts` | Destination selection, verified export and browser handoff |
| `wakeLock.ts`, `state.ts`, `errors.ts` | Transfer resources, typed UI state and actionable failure messages |

The wire protocol remains in `src/lib/transfer/protocol.mjs`, storage sinks in
`src/lib/transfer/storage.ts`, and the disk I/O worker in `public/opfs-sync-writer-v6.worker.js`.
The Next.js configuration does not proxy upload/download requests: file bytes
travel on the WebRTC data channel, not through the frontend or signaling server.
The UI exposes polite status updates, assertive errors, labelled progress bars,
keyboard-operable invite controls and explicit retry actions.

## Rooms and recovery

Invite codes are 10 Crockford Base32 characters (50 bits of randomness); internal transfer IDs remain 128-bit hexadecimal values. Each WebSocket is bound to its room and role;
only registered members can negotiate or evict the receiver. Redis uses atomic owner
checks for claim release, renewal and eviction. Exact origin checks and signaling/
join rate limits restrict abuse. File names, counts, sizes, IDs and duplicate manifest destination names
are checked before files are offered or written.

A live signaling socket sends a heartbeat every 30 seconds. Each heartbeat renews only
its own room claim and private reconnect token (15-minute safety TTL), and its
connection lease (210-second TTL). There is no absolute five-minute expiry:
the backend closes sockets after three minutes without activity. Closing a live sender
releases its room claim; browser suspension can expire it. Each joined tab owns a
random 128-bit reconnect token (only its hash and attempt number are stored in Redis).
A reconnect with the same token and a newer attempt can replace a stale WebSocket,
including when switching Wi-Fi to mobile data. Stale sockets cannot renew, relay or
release the replacement claim. A new participant cannot evict an occupied slot using
only the invite code. Token state expires after 15 minutes without renewal and is
revoked on an explicit kick. Tokens live only in the current tab, not across page reloads.
Continuous ICE disconnection for five seconds or an immediate ICE failure triggers a
fresh negotiation; short recoverable disruptions keep the existing connection.
Network reconnection makes up to four attempts with 1, 2, 4 and 8-second delays.
Lost Pub/Sub messages are recovered by a fresh bounded negotiation, not replayed blindly.

Redis subscription startup runs independently of HTTP startup and retries every ten
seconds. /live only checks HTTP liveness; /ready (also /health) checks a background
Redis PING (every 15 seconds, stale after 35 seconds) and the signaling subscription,
and returns 503 while draining.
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
- TURN_KEY_ID and TURN_KEY_API_TOKEN: Cloudflare Realtime TURN key ID and key secret;
  set on Render only, never commit them or put them in Vercel.
- Optional TURN_ENABLED=true (set false to stop issuing new credentials) and
  TURN_CREDENTIAL_TTL_SECONDS=21600 (60–21600).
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

Refresh **both** sender and receiver tabs after deploying v6; earlier wire versions
are incompatible and receive an actionable refresh message. Old v5 (and earlier) partial files
cannot resume under the new checksum format and start from zero. The TURN upgrade does not change the v6 file-transfer wire format.

For device-local checksum comparisons, open [/checksum-benchmark](https://p2p-peer-link.vercel.app/checksum-benchmark) after deployment.
The diagnostic compares the original 64 KiB and previous 1 MiB native chains, the
current 4 MiB native chain and an incremental WASM implementation of the same 4 MiB chain. It never uploads the
selected file. WASM is not used in production transfers.

WebRTC data channels use encrypted DTLS transport ([RFC 8831](https://www.rfc-editor.org/rfc/rfc8831));
the service does not independently verify the human identity of each peer or provide
a separate identity-verification/encryption layer above signaling. Invites are bearer secrets. The signaling backend handles
connection metadata, not file content. Direct connection availability still depends
on the networks involved and any configured TURN service.

## Cloudflare TURN

When both room participants begin negotiating, each asks the signaling backend
for temporary ICE server credentials using its already-joined WebSocket. The backend
checks the live Redis room owners and shared issuance limits, calls Cloudflare's
[credential generation API](https://developers.cloudflare.com/realtime/turn/generate-credentials/)
and replies privately to that socket. Permanent credentials remain on Render.
No unauthenticated HTTP credential endpoint or static `NEXT_PUBLIC_TURN_*` configuration
is used. Remove any old public TURN credential variables from Vercel; rotate them
if they were exposed previously.

WebRTC still uses `iceTransportPolicy: 'all'`, allowing direct paths and a Cloudflare
relay over UDP, TCP or TLS (including port 443). The browsers select the working
candidate pair, normally preferring a direct route when possible. The sender and
receiver show **Connection: Direct (P2P)** or **Connection: TURN relay** when their
browser provides selected-pair statistics. A gathered TURN candidate alone does not
mean that file traffic used TURN.

If Cloudflare fails to issue credentials within the bounded wait, direct-only
negotiation still proceeds. Redis failures continue to fail closed. The credential
request is made once per new peer negotiation, including reconnection, not per file
or chunk. Six-hour credentials accommodate long transfers; an uninterrupted relay
near or beyond this expiry can lose connectivity and need a fresh negotiation.
There is no in-place rotation of active TURN allocations in this version.

Deploy backend first, then frontend. Refresh both tabs; no new Vercel environment
variables are required. Try one file on the same Wi-Fi, then one across unrelated
networks (for example Wi-Fi and mobile data, or two cities). Confirm that the file
completes, and check the path indicator plus your Cloudflare TURN usage dashboard.
A successful direct connection is expected on compatible networks; it does not
prove relayed traffic was used. TURN improves reachability, not guaranteed speed.
File payloads remain encrypted WebRTC data; the Render backend does not relay them.

See [OPERATIONS.md](OPERATIONS.md) for the shared credential limits, monitoring and
billing safeguards. Issuance limits are not a hard cap on relayed bytes.

## Intentional stops and reconnects

Sender Disconnect Peer, Kick & New Code and Cancel & Start Over announce departure
over the data channel and signaling path. The sender waits up to 1.5 seconds for the
receiver acknowledgement before teardown. Departure signals bypass pending disk work.
The receiver cancels scheduled retries, clears its download queue and discards the active
partial on an intentional departure. Per-file Cancel stops queued downloads and
automatic resume; the live connection remains usable once the cancellation barrier
is confirmed. If confirmation times out, retry the connection manually.

A live data channel clears the negotiation timer. Signaling-only errors do not restart
an open receiver data channel or replace transfer progress with a reconnecting message.
A receiver whose reconnect claim was revoked by a sender kick stops retrying even
if it missed the kick notification. Abrupt process termination or loss of both
notification paths can still look like a network interruption because no intentional
departure signal can be delivered. Deploy the compatible backend before the new
frontend (old clients may join the new backend, but old backends reject the new
join payload); refresh both browser tabs once after deployment.
