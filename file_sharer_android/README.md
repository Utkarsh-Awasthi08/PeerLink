# PeerLink Android — native prototype

Kotlin + Jetpack Compose, Android 10 (API 29) and newer. Native libwebrtc for transfers; no WebView or JavaScript runtime. The website, macOS and Windows clients use the same v6 wire protocol. Windows also uses this project’s Kotlin `core` module.

## Implementation phases

1. **Project and core:** Gradle wrapper, separate JVM transfer engine, strict v6 metadata validation, secure invite codes.
2. **Storage and transfer:** Android document picker for sender; MediaStore Downloads for receiver. Stream 4 MiB reads/hash blocks, negotiate up to 256 KiB frames, allow 16 unacknowledged frames. ACK only after successful writes; sync verified checkpoint blocks. Publish only after final size and SHA-256 verification. No full-file memory fallback.
3. **Connectivity:** Existing production WebSocket signaling, original origin allowlist, native ICE/STUN, temporary Cloudflare TURN credentials when enabled by the backend, bounded retries (1/2/4/8 seconds), reconnect-token room reclaim, deliberate end/cancel barriers, Direct/TURN route indicator.
4. **Background work:** User-started foreground dataSync service, ongoing notification, active-transfer partial wake lock, bounded incoming native callback queue and one serial transfer executor. The Activity does not own the session.
5. **Interface:** Send/Receive, file and folder selection and removal, add files/folders while connected and idle, copy invite, Get/Again, verification result, byte progress, actual payload speed and smoothed ETA, pause/resume, retry, cancel, disconnect and kick.
6. **Verification:** JVM regression suite, browser and Swift wire interoperability tests; Compose/native Android source compilation. Automated checks do not replace current-build APK packaging and real-device verification.

## Build on your Mac

Prerequisites: JDK 21, Android SDK platform 35 and build-tools, Node.js for wire interoperability tests. Use a normal terminal with permission to start the local Gradle daemon and download dependencies. Android Studio can also open this folder directly.

From the repository root:

```sh
cd file_sharer_android
export JAVA_HOME=$(/usr/libexec/java_home -v 21)
export ANDROID_HOME="$HOME/Library/Android/sdk"
./gradlew :core:test :core:browserInterop :app:assembleDebug
```

Debug APK: `app/build/outputs/apk/debug/app-debug.apk`. This is a sideloadable developer build, not a signed Play Store release.

Install with USB debugging enabled:

```sh
"$ANDROID_HOME/platform-tools/adb" install -r app/build/outputs/apk/debug/app-debug.apk
```

Or copy the APK to the phone and open it using the Android package installer.

Optional Swift interoperability check (after building the macOS `ProtocolHarness` and running `:core:browserInterop`):

```sh
node scripts/macos-interop.mjs core/build/interop/harness ../file_sharer_macos/.build/debug/ProtocolHarness
```

## Architecture

- `core/`: platform-independent wire protocol, transfer state machine, storage interfaces, speed/ETA estimator, JVM tests.
- `app/.../AndroidStorage.kt`: Android document-provider source and pending MediaStore download destination.
- `app/.../NativePeer.kt`: native libwebrtc data channel and ICE statistics; bounded mailbox.
- `app/.../Signaling.kt`: WebSocket and ephemeral TURN configuration.
- `app/.../PeerSession.kt`: room lifecycle, retry, checkpoints, intentional disconnect.
- `app/.../TransferService.kt`: foreground service, notifications, wake lock, activity-independent state.
- `app/.../MainActivity.kt`: Compose UI.
- `scripts/`: real browser/Swift protocol interoperability checks.

## Storage, integrity and background behavior

- Choose local regular files or select a folder with the Android document-tree picker. Nested files are included as individual files, subject to manifest limits. Providers that do not expose a reliable size and regular file (for example, some remote cloud providers) are rejected with guidance to download locally first.
- Verified downloads appear in **Downloads/PeerLink**; a pending MediaStore row is not publicly visible before verification. Android's media provider handles filename collisions; the prototype does not ask for a custom destination.
- A network interruption can resume from the last successfully written and synced 4 MiB checksum checkpoint, using the same room and file ID. A final partial block can also be checkpointed. At most one uncommitted checkpoint block must be resent. The source prefix is rechecked before continuing.
- Checkpoints survive connection loss while the service process lives. Force-stop, reboot, process death, deleting the source or a terminated room are not resumable in this prototype. Normal cancellation/disconnect removes unpublished files; abrupt process death can leave pending rows for Android to expire.
- The service runs while the user keeps the room open, including when the UI is hidden. A partial wake lock is held only while the transfer/cancellation barrier is active; it is released when idle, on failure, and on service destruction.
- Android may still limit background activity due to device-specific power management, thermal pressure, user force-stop, or system termination. Android 15+ (target API 35) imposes an aggregate six-hour background dataSync limit per 24-hour window; the service handles the timeout and stops promptly. This is not a guarantee of uninterrupted transfer under every condition.
- Transport uses encrypted WebRTC; TURN forwards encrypted data, and the signaling backend does not store file contents. This does not independently verify peer identity.
- No permanent TURN credentials are embedded in the APK.

## Testing

Automated checks verified in development:

- 23 JVM tests: checksum, secure codes/chunk negotiation, unsafe names/manifests, every supported chunk size, zero-byte files, bounded credits, corruption, disk-write failure, checkpoint resume, invalid prefix, cancellation/retry barrier, deliberate session end, transfer timeout, invalid protocol, excessive JSON nesting, premature EOF, forged ACK, cancellation timeout and payload rate.
- Browser ↔ Kotlin: two real protocol-engine tests, each transferring 4,194,427 bytes and comparing the output byte-for-byte.
- Swift ↔ Kotlin: two real protocol-engine tests, each transferring 4,194,427 bytes and comparing the output byte-for-byte.
- Android source and Compose compiler check using the installed Android SDK and pinned library artifacts; app resources compiled with aapt2.

The workspace's sandbox blocked the Gradle daemon's local socket binding. The tests above were run through the installed Kotlin compiler/JUnit and the native/JS protocol harnesses; the full Gradle APK build and instrumented device tests for that run were **not** completed. Earlier prototypes were manually exercised on a phone and Mac; repeat acceptance checks with the current build. Run the build above on your Mac to produce the APK.

### Manual acceptance checklist

Use the deployed website, installed Mac app and an Android phone running the debug APK:

| Scenario | Expected result |
| --- | --- |
| Send and receive 22 MB / 117 MB on the same Wi-Fi (website and Mac app) | Both directions connect, file matches and verified status appears |
| Transfer 500 MB or 1 GB | Progress is accurate, memory remains bounded, completed file appears in Downloads |
| Home button, switch another app, lock screen during transfer | Transfer notification remains; verify continued progress and compare the elapsed time. OS/device limits may still apply |
| Change Wi-Fi to mobile data mid-download | Reconnect the same room and resume from the synced checkpoint; try Retry if automatic attempts expire |
| Different cities/networks | TURN relay where direct ICE fails; verify both directions and checksum |
| Cancel from either peer; Get again | Partial download removed, no stale frames, new request works |
| Kick or disconnect | Receiver stops retrying after deliberate session end |
| Decline notification permission | App still attempts transfer; notification drawer visibility may be limited by Android |
| Low disk space; inaccessible source; duplicate names | Actionable failure; no published corrupt file or RAM fallback |
| Rotate screen/reopen Activity | Existing service session and progress remain visible |
| Stop app/service or reboot | Transfer stops; start a fresh session (not process-death resume) |

For performance comparisons, use the same sender and receiver devices, same file, direction, connection path (Direct vs TURN), and total elapsed time. Compare 3–5 runs; the displayed speed uses recent acknowledged/written payload bytes and a separately smoothed ETA.
