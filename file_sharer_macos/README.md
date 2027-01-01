# PeerLink for macOS — native prototype

Separate Swift / SwiftUI application for the existing PeerLink service. No new backend is required.

## Development phases

1. **Foundation:** create an independent Swift package; pin a native WebRTC binary; document wire compatibility.
2. **Native transport:** connect to the existing signaling WebSocket; exchange SDP and ICE; request short-lived TURN credentials; create an ordered, reliable data channel.
3. **File protocol:** implement version 6, validated manifests, bounded chunk windows, streaming SHA-256 chain, safe disk writes, cancellation, in-session resume checkpoints and timeouts.
4. **Native experience:** Send/Receive views, Finder selection and save dialog, room code, file/folder selection, pause/resume, verified byte progress, disconnect, retry, and active-transfer App Nap protection.
5. **Verification and packaging:** unit and protocol interoperability tests, native WebRTC loopback, package an ad-hoc signed app/DMG, document real-device tests and remaining limitations.

The website and native apps share the v6 protocol; no backend changes are required. Select folders before creating an invite or add a folder when connected and idle. Nested files are shared individually, not as a recreated directory tree.

## Architecture

| Directory | Responsibility |
| --- | --- |
| `Sources/PeerLinkMac` | SwiftUI native window, Finder file selection, save dialog, room code, progress and controls. |
| `Sources/PeerLinkTransport` | Native URLSession WebSocket signaling, native libwebrtc data channel, ICE/STUN/TURN, room/retry lifecycle, power activity. |
| `Sources/PeerLinkCore` | Version-6 transfer state machine, manifest/metadata validation, sliding window, CryptoKit checksum, destination/partial files. |
| `Sources/ProtocolHarness` | Test-only stdin/stdout adapter; never packaged in the application. |
| `Tests`, `scripts` | XCTest suites, local WebSocket fixture, interoperability test with the real web transfer engine, packaging. |

- Signaling: `wss://peerlink-backend-fl6p.onrender.com/signaling`.
- Frontend: `https://p2p-peer-link.vercel.app`; the current backend origin allowlist accepts this origin. Socket role, room and reconnect claim are still checked server-side.
- Native WebRTC: community build of Google's libwebrtc, pinned to stasel/WebRTC 154.0.0 with the published SHA-256 checksum. The package script downloads and verifies it; the framework is not committed. Its redistribution notice is included in the app bundle. Review upstream notices and update policy before public release.
- The data channel is reliable and ordered. ICE tries direct paths and TURN is requested only for negotiation if the backend advertises availability. No permanent TURN credentials are embedded in the application.
- The protocol uses a 4 MiB streaming SHA-256 chain and up to 16 in-flight data frames. Wire chunks are selected from the remote SDP's advertised SCTP size (up to 256 KiB, 64 KiB fallback when unknown). ACKs follow native disk writes, with a synchronized checksum checkpoint after each complete block.
- Receivers write directly to a private temporary file in the chosen destination folder and publish the file only after size and checksum verification. Existing files are not overwritten.
- On accidental connection loss, the current process can reconnect to the same room and replay only from the last verified checksum boundary. The sender rechecks that prefix before continuing. Deliberate disconnect/kick/cancel does not auto-resume the canceled transfer.
- Transfers use a serial background queue and native WebRTC threads, not a web page, WebView, or OPFS. A transfer-scoped power activity prevents App Nap and idle system sleep while active; it is released when the transfer ends. Manual sleep, lid closure, shutdown, a force quit, loss of network, or suspension of a browser on the *other* device can still interrupt a transfer.

## Build and run on a Mac

Requirements: macOS 13 or newer, Xcode/Swift 5.10+ (tested on Swift 6.2.4 and Apple Silicon), internet access for the first download. Node.js is needed for the signaling fixture and browser protocol test (already used by the web project).

From repository root:

```bash
cd file_sharer_macos
./scripts/prepare-webrtc.sh
./scripts/swift-local.sh test
./scripts/build-dmg.sh
open dist/PeerLink-0.1.2-arm64.dmg
```

The build script packages the current machine architecture. It produces `dist/PeerLink.app`, a compressed DMG, and a ZIP fallback. On an Intel Mac the output filename ends in `x86_64`. The native WebRTC binary includes both Mac architectures but this prototype builds the host architecture only.

Drag PeerLink into Applications (or launch the local build directly). The package is **ad-hoc signed**, not Developer ID-signed or notarized. It is intended for local testing, not public distribution. Do not disable macOS security settings to install it.

## Automated verification

```bash
./scripts/swift-local.sh test
./scripts/swift-local.sh build --product ProtocolHarness
node scripts/browser-interop.mjs .build/debug/ProtocolHarness
```

Core-only tests without downloading the native binary:

```bash
PEERLINK_CORE_ONLY=1 ./scripts/swift-local.sh test
```

Optional real production signaling test (creates and closes one empty room; does not request TURN):

```bash
PEERLINK_LIVE_TEST=1 ./scripts/swift-local.sh test --filter NativeTests.testLiveSignalingRoomClaim
```

### Earlier prototype test results (30 December 2026)

- In an earlier run, 12 automated XCTest tests passed: nine core tests, one actual native WebRTC loopback file transfer, one native local WebSocket room/TURN envelope test, and one TURN response validation test.
- The opt-in live smoke test is skipped by default. When explicitly attempted in the managed execution environment, native DNS resolution of the Render hostname failed. The local native WebSocket test passed; this does not prove the deployed backend connection.
- The JavaScript transfer engine used by the website interoperated with Swift in **both directions**: 4,194,427 bytes transferred and verified each way.
- Release app compiled for arm64 and passed strict code-signature validation. Compressed DMG checksum verification passed. The managed environment cannot launch the graphical app through Launch Services; the actual install/window and cross-device tests below must be done on a normal Mac session.
- These are local functional tests, not a transfer-speed benchmark, soak test, proof of cross-network TURN operation, or an assertion that all browser background restrictions have been solved.

## Real-device test checklist

Use the deployed website and a small file first, then larger files.

1. **Mac app → phone:** choose Send, select a file, create a room; enter the room code at the website on your phone and tap Get. Compare sizes and verify the download opens.
2. **Phone → Mac app:** create a room on the phone website; join in the app and click Get. Choose a new destination in Finder. Check only a verified file is published.
3. **Background:** start a 500 MiB–1 GiB transfer with both devices on the same Wi-Fi. Switch Mac windows/tabs for a minute without sleeping the Mac. The app should continue; keep the phone browser foregrounded so its browser policy does not confuse this test.
4. **Reconnection:** interrupt Wi-Fi on one device during a large transfer, restore it, and retry if necessary. Verify the Mac receiver rolls back at most one unfinished checksum block and resumes from its last checkpoint.
5. **Cancellation and kick:** cancel mid-transfer, confirm the partial file disappears, then transfer again. Kick the receiver; verify it does not reconnect to the former invite.
6. **Cross-network:** connect the Mac and phone to separate networks; verify the transfer and, if selected, a TURN relay connection. Check Cloudflare usage.
7. **Permissions:** try a folder without write permission, an existing output filename, and an insufficient-storage scenario. The app should show an error without claiming success.

## Before public release

- Real Mac/browser/phone interoperability, cross-network TURN, window-switch and extended throughput/memory testing.
- Add restart-resilient encrypted checkpoint persistence and orphan-partial cleanup if transfers must resume after an app restart. Current checkpoint objects live only for the lifetime of the app; a hard kill can leave a hidden `.peerlink-*.part` file in the destination folder.
- Improve handling of simultaneous network changes and other unusual reconnect scenarios; the bounded retry and cancellation paths are implemented but not physically verified across devices.
- Independent peer identity verification (currently WebRTC encrypted transport and room-code signaling trust).
- Developer ID signing, hardened runtime, notarization, installer verification, universal/Intel build if desired, update mechanism, and dependency security review.
- Test the current macOS build with the Android and Windows prototypes as well as the website.

### Throughput display

Both clients display payload bytes acknowledged/written over a rolling 3-second window (decimal MB/s, refreshed about every 500 ms), with ETA separately smoothed over a 5-second time constant. Stalls decay to zero; resume offsets are not counted as new bytes. This is not the full-file average from clicking Get to verification/export.
