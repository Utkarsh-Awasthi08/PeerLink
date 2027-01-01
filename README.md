# PeerLink

Cross-device file sharing with encrypted WebRTC transport.

- **Website:** [p2p-peer-link.vercel.app](https://p2p-peer-link.vercel.app)
- **Stack:** Next.js, TypeScript, Spring Boot, Redis, WebRTC and Cloudflare TURN
- **Downloads:** [macOS, Windows and Android apps](https://p2p-peer-link.vercel.app/downloads) — public preview; native apps avoid browser-tab throttling, but device and network limits still apply.
- **Native apps:** [macOS (SwiftUI)](file_sharer_macos/README.md), [Android (Kotlin/Compose)](file_sharer_android/README.md), [Windows (Kotlin/JVM)](file_sharer_windows/README.md)

## What it does

- Share files or select a folder using a private 10-character room code or invite link.
- Add files or a folder to an existing session when transfers are idle. Folder contents are shared as individual files; folder structure and empty folders are not recreated. Duplicate names and manifest limits apply.
- See transferred bytes, file size, progress and recent transfer speed.
- Let receivers choose individual files or queue downloads.
- Transfer files directly when possible; use a TURN relay when needed.
- Pause or cancel a transfer, disconnect a receiver, or generate a new room code.
- Resume eligible disk-backed downloads after an interruption or receiver reload.
- Verify the file size and checksum before reporting a successful download.

## How it works

1. The sender selects files and creates a room.
2. The receiver joins with the code or link and chooses a file.
3. The backend exchanges connection details through WebSocket signaling and Redis.
4. PeerLink clients negotiate a direct WebRTC connection or a TURN relay.
5. The sender reads and hashes the file while transferring it; the receiver saves and verifies it.

## Transfer and storage

- **Flow control:** Up to 16 chunks (4 MiB) can be unacknowledged. The receiver acknowledges writes before the sender fills the window again.
- **Chunk size:** Up to 256 KiB; reduced when the browser reports a smaller WebRTC limit.
- **Integrity:** A SHA-256 chain uses 4 MiB blocks. Its final value is not a conventional whole-file SHA-256 digest.
- **Disk storage:** Where supported, OPFS stages the download before verification and export. A selected folder may overwrite an existing file with the same name.
- **Memory storage:** The default limit is 32 MiB when OPFS is unavailable. An explicit fallback of up to 64 MiB is available for eligible storage-open failures; memory downloads cannot resume.
- **Resume:** Checkpoints are saved at 4 MiB boundaries or EOF. Browser disk checkpoints can be eligible for up to 24 hours, including after receiver reload; the original sender and source files must remain available. Native prototypes resume while their session process remains alive. Uncheckpointed bytes may need to be resent.
- **Limits:** Available browser storage, free disk space, memory and network conditions affect transfers. Disk staging and export can require space for two copies.
- **Background activity:** Native apps run transfer work outside their interface; Android uses a foreground service and macOS uses an active-transfer power activity. Browser throttling, device sleep, process termination and OS power policies can still slow or interrupt transfers.

## Connections and security

- Invite codes contain 50 bits of randomness; share them only with the intended receiver.
- WebSocket messages are bound to their room and role. Redis-backed limits and owner checks protect room membership across backend instances.
- A tab-specific private reconnect token can replace a stale socket after a network switch. Tokens expire and are revoked on an explicit kick.
- Four automatic reconnection attempts use delays of 1, 2, 4 and 8 seconds. Manual retry resets the attempt budget.
- WebRTC encrypts file traffic. The app does not independently verify the human identity of each peer; protect the invite and confirm the recipient through a trusted channel.
- The signaling backend handles connection metadata, not file contents. A TURN provider can relay encrypted file traffic when a direct connection is unavailable.
- Cloudflare TURN credentials are temporary and requested during negotiation. Permanent credentials stay on the backend.

## Local development

**Requirements:** Node.js 22+, Java 17, Maven and Redis.

1. Start Redis and run the backend:

   ```bash
   export REDIS_URL=redis://localhost:6379
   cd file_sharer_backend
   mvn spring-boot:run
   ```

2. In a separate terminal, install frontend dependencies:

   ```bash
   cd file_sharer_frontend
   npm ci
   ```

3. Create `file_sharer_frontend/.env.local`:

   ```env
   NEXT_PUBLIC_APP_URL=http://localhost:3000
   NEXT_PUBLIC_WS_URL=ws://localhost:8080/signaling
   ```

4. Start the frontend with `npm run dev` and open `http://localhost:3000`.

## Deployment

- See [RELEASING.md](RELEASING.md) for downloadable app packages and signing requirements.

- The root [render.yaml](render.yaml) is the canonical backend deployment configuration.
- Configure the backend on Render:
  - `REDIS_URL`: Redis connection URL; keep it secret.
  - `PEERLINK_ALLOWED_ORIGINS`: exact frontend origins.
  - `TURN_KEY_ID` and `TURN_KEY_API_TOKEN`: Cloudflare credentials; keep them server-side.
  - Optional: `TURN_ENABLED`, `TURN_CREDENTIAL_TTL_SECONDS`, `REDIS_CONNECT_TIMEOUT`, `REDIS_COMMAND_TIMEOUT` and `PEERLINK_METRICS_TOKEN`.
  - Set `PEERLINK_TRUSTED_PROXY_CIDRS` only after verifying the actual proxy networks; see [OPERATIONS.md](OPERATIONS.md).
  - Health check: `/ready`. Use `/live` for liveness.
- Configure Vercel with these public build-time values:

  ```env
  NEXT_PUBLIC_APP_URL=https://p2p-peer-link.vercel.app
  NEXT_PUBLIC_WS_URL=wss://peerlink-backend-fl6p.onrender.com/signaling
  ```

- Rebuild the frontend after changing public variables. Do not put Redis or permanent TURN credentials in frontend variables.
- Deploy compatible backend changes before frontend changes and refresh both peer tabs after protocol updates.
- See [OPERATIONS.md](OPERATIONS.md) for proxy configuration, TURN limits, monitoring and graceful shutdown.

## Tests and diagnostics

- **Frontend tests:** `cd file_sharer_frontend && npm test`
- **Native apps:** See each app README for build and test commands. Windows shares the Android Kotlin `core` module.
- **Backend tests:** `cd file_sharer_backend && mvn test`
- **Type checking:** `cd file_sharer_frontend && npx tsc --noEmit`
- **Checksum benchmark:** [/checksum-benchmark](https://p2p-peer-link.vercel.app/checksum-benchmark) compares local read and hash methods without uploading the file. Production transfers use the native implementation.
- **Manual checks and integration tests:** See [TESTING.md](TESTING.md), including the optional disposable Redis test.
- **Timeouts:** Storage operations and transfer waits generally have a 30-second deadline; final verification and export are also subject to bounded deadlines.

## Project structure

- `file_sharer_frontend/src/app/` — pages and interface.
- `file_sharer_frontend/src/lib/peer/` — signaling, WebRTC, transfer sessions and recovery.
- `file_sharer_frontend/src/lib/transfer/` — transfer protocol and storage.
- `file_sharer_frontend/public/opfs-sync-writer-v6.worker.js` — disk writing and verification worker.
- `file_sharer_backend/` — Spring Boot signaling, Redis coordination, TURN credentials and operations.
- `file_sharer_macos/` — SwiftUI macOS prototype.
- `file_sharer_android/` — Android prototype and shared Kotlin transfer engine.
- `file_sharer_windows/` — Kotlin/JVM Windows prototype; uses the Android `core` module.
