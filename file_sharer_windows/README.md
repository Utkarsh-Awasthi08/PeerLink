# PeerLink for Windows — desktop prototype

## Development phases

- **1 — Foundation:** Kotlin/JVM 2.1.20, Java 21, desktop Swing UI and native WebRTC (webrtc-java 0.20.0).
- **2 — Signaling:** reuse the current backend, Redis room claims, 10-character invites and Cloudflare temporary TURN credentials.
- **3 — Transfer:** share the exact v6 Kotlin engine with Android; bounded 16-chunk window, up to 256 KiB messages, SHA-256 chain in 4 MiB blocks, cancellation, pause, and verified checkpoint resume.
- **4 — Interface:** choose files or folders, remove draft files, add files/folders after connection, Get/Again, choose save destination, byte progress, speed, ETA, retry, disconnect and kick.
- **5 — Verification and packaging:** JVM unit tests, real native WebRTC loopback, protocol interoperability, Windows build script and GitHub Actions artifact.

No separate signaling server is required. Files travel between peers directly or through an encrypted TURN relay. The sender reads files incrementally; the receiver writes to a temporary file adjacent to the chosen destination, only publishes after integrity checks, and never replaces an existing destination.

## Build on Windows

Install a 64-bit JDK 21 and set `JAVA_HOME`. From a PowerShell prompt:

```powershell
cd file_sharer_windows
.\gradlew.bat :core:test test
.\gradlew.bat run
```

Create a portable Windows application including its Java runtime:

```powershell
.\scripts\build-windows.ps1
```

Find `dist/<timestamp>-app-image/PeerLink/PeerLink.exe`. Keep the entire PeerLink directory together. Java does not need to be installed separately on the recipient's computer.

For an unsigned installer, install WiX Toolset 3.x, add its `bin` directory to PATH, then:

```powershell
.\scripts\build-windows.ps1 -Installer
```

The installer is created in `dist/<timestamp>-exe/`. Windows SmartScreen can warn about unsigned software. Sign the binaries and installer before a public release. Building a Windows executable requires Windows; macOS cannot run Windows jpackage.

If PowerShell prevents running a local script, use the GitHub workflow rather than changing system-wide execution policy.

## Build using GitHub Actions

A push to `feat/Initial-Windows-App` starts the Windows build when it changes the Windows app, shared Android core, or workflow. Open **Actions → PeerLink Windows prototype** and select the latest run. After the run succeeds, download **PeerLink-Windows-x64** from the run’s **Artifacts** section, extract it on Windows, then run PeerLink.exe from the application folder. If the run fails, inspect the failed step; an artifact is not guaranteed. For manual runs or the optional installer, the workflow must first exist on the default branch. The optional installer input requires WiX on the runner.

## Test results and next tests

- Native desktop sources compile against the pinned WebRTC Java API.
- Five desktop tests passed on Apple Silicon: nested folders and file limit, changed source detection, checkpoint rewind and non-overwriting publication, partial cancellation, and real native WebRTC loopback with byte-for-byte file verification.
- Actual Windows storage adapter and Kotlin protocol exchanged and verified a 4 MiB+123 B test file with the JS website engine and Swift macOS engine in both directions.
- Shared Kotlin core: 23 tests passed (pause, cancellation, resume, corruption, limits and Android document-tree traversal).
- Windows executable generation, actual Windows-native WebRTC, Windows Firewall, and GUI behavior still need testing on a Windows x64 machine or runner. The local Gradle daemon was blocked by the development environment; direct compilation and tests were used instead.
- On a Windows device, verify Windows → Android, Android → Windows, Windows → website, website → Windows, direct and TURN relay, pause/resume, deliberate disconnect, kick, network switching and large files. Minimize or switch windows while monitoring the transfer, and compare checksums of saved files.
- Folder selection recursively includes regular files and skips symbolic links. It intentionally matches the website's flat manifest: folders are not recreated at the destination, empty folders are not transferred, duplicate names or oversized manifests must be corrected.
- During ordinary minimization and app switching, the worker and WebRTC connection do not depend on an active window. Windows sleep, shutdown, closing the application, and process termination still interrupt transfers. This prototype does not persist cross-process checkpoints or prevent OS sleep.

The shared `core` module is located under `file_sharer_android/core`; both native Kotlin clients use it to avoid protocol drift. Review the native library and bundled dependency licenses before public distribution.
