# PeerLink website

Next.js interface for sharing files with PeerLink browsers and native apps over encrypted WebRTC.

## Run locally

From this folder, with Node.js 22+ and the backend running:

```sh
npm ci
```

Create `.env.local`:

```env
NEXT_PUBLIC_APP_URL=http://localhost:3000
NEXT_PUBLIC_WS_URL=ws://localhost:8080/signaling
```

Run `npm run dev`, then open http://localhost:3000. See the [project README](../README.md) for backend setup and production environment variables. These public variables must not contain secrets.

## Features

- Select files or a folder; files in subfolders are listed individually. The receiver does not recreate folder structure or receive empty folders. Duplicate names and manifest limits apply.
- Add files or a folder after a peer connects when the transfer is idle. The sender can pause, resume or cancel; receivers can request individual files and queue downloads.
- Show transferred bytes and total size, percentage, recent throughput and estimated time. Room codes are shown to the sender when an invite is needed, rather than throughout an active session.
- Use direct WebRTC when possible or an encrypted TURN relay when necessary. The backend handles signaling, not file contents; peer identity is not independently verified.
- Receive to supported browser storage, verify size and a SHA-256 chain, then save. Browser storage and RAM limits apply. Disk-backed checkpoints can allow resume; see the [project README](../README.md).
- Background tabs or device sleep can slow or interrupt transfers. Keep the sender and receiver available during a transfer.

## Checks

```sh
npm test
npx tsc --noEmit
```

The [checksum benchmark](https://p2p-peer-link.vercel.app/checksum-benchmark) measures local reads and hashing, not network speed. The [test plan](../TESTING.md) covers interoperability and manual device checks.
