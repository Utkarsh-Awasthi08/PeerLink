# PeerLink app releases

The website's [Downloads page](https://p2p-peer-link.vercel.app/downloads) links only to a complete published GitHub release. App binaries are not checked into Git or hosted on Vercel.

## Initial public preview

- Published on 1 January 2027: [PeerLink — First Public Preview](https://github.com/Utkarsh-Awasthi08/PeerLink/releases/tag/v0.1.0-preview.1).
- Source: the tested app sources on the Windows application branch (commit `8a134f7`). The website download page is a subsequent change.
- GitHub release tag: `v0.1.0-preview.1`.
- The release is marked as a pre-release.
- Published **all four** files from the local `release-dist/` folder:
  - `PeerLink-macOS-arm64.dmg` — macOS 13+, Apple silicon; app version 0.1.2; ad-hoc signed, not notarized.
  - `PeerLink-Windows-x64.zip` — Windows 10/11 x64; version 0.1.0; unsigned portable application with bundled Java runtime.
  - `PeerLink-Android.apk` — Android 10+; version 0.1.0; debug-signed.
  - `SHA256SUMS.txt` — SHA-256 hashes for each downloadable package.
- The Windows ZIP from the tested build has been repacked to remove macOS-only archive metadata; the remaining entries have been byte-compared with the original.
- All four uploaded assets were verified in the public GitHub release API; the binary SHA-256 digests match the local manifest.
- The website uses the exact tag and asset names; a draft or incomplete release does not display active download buttons. Allow up to five minutes for cached release information to refresh.
- The website and native apps share the current online signaling service. Offline transfers and multiple desktop transfer windows are not included.
- Verify the packages before release: `cd release-dist && shasum -a 256 -c SHA256SUMS.txt`.
- Do not add package files, signing credentials, keystores or tokens to Git.

## Before a stable release

- Sign and notarize the macOS app with a Developer ID certificate.
- Use a dedicated, securely stored Android release signing key. Debug-to-release upgrades may require uninstalling the preview.
- Sign Windows executables/installers with an appropriate code-signing certificate.
- Build from the tagged source, check bundled third-party notices and licenses, verify checksums, and test installation and transfers on supported operating systems.
- Update the pinned release tag and app details in `file_sharer_frontend/src/lib/appDownloads.ts` when publishing a new release.
- Test downloads on the production website, including a native-to-browser and a native-to-native transfer.
