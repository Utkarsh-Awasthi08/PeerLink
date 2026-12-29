#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -d Vendor/WebRTC.xcframework ]] || scripts/prepare-webrtc.sh
scripts/swift-local.sh build -c release --product PeerLink
BIN="$(scripts/swift-local.sh build -c release --show-bin-path)"
mkdir -p dist
APP="$PWD/dist/PeerLink.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Frameworks" "$APP/Contents/Resources"
cp "$BIN/PeerLink" "$APP/Contents/MacOS/"
ditto "$BIN/WebRTC.framework" "$APP/Contents/Frameworks/WebRTC.framework"
cp Resources/Info.plist "$APP/Contents/"
cp Resources/PeerLink.icns "$APP/Contents/Resources/"
cp Vendor/WebRTC.xcframework/LICENSE "$APP/Contents/Resources/WebRTC-LICENSE.txt"
# Use the bundled framework, so a machine without Xcode or the repo can launch it.
install_name_tool -add_rpath '@executable_path/../Frameworks' "$APP/Contents/MacOS/PeerLink"
# The Swift linker may add an Xcode-specific rpath; it is unnecessary on user Macs.
while IFS= read -r path; do
    if [[ "$path" == */Xcode*.app/* ]]; then install_name_tool -delete_rpath "$path" "$APP/Contents/MacOS/PeerLink"; fi
done < <(otool -l "$APP/Contents/MacOS/PeerLink" | awk '/LC_RPATH/{getline;getline;print $2}')
codesign --force --sign - "$APP/Contents/Frameworks/WebRTC.framework"
codesign --force --sign - "$APP"
codesign --verify --deep --strict "$APP"
plutil -lint "$APP/Contents/Info.plist"
STAGE="$(mktemp -d "$PWD/.build/dmg-stage.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
ditto "$APP" "$STAGE/PeerLink.app"
ln -s /Applications "$STAGE/Applications"
VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' Resources/Info.plist)"
DMG="$PWD/dist/PeerLink-$VERSION-$(uname -m).dmg"
if ! hdiutil create -volname "PeerLink" -srcfolder "$STAGE" -format UDZO -ov "$DMG"; then
    # Some managed build environments cannot attach a temporary device.
    # Create an HFS image without attaching it, then convert to compressed UDIF.
    HYBRID="$STAGE-hybrid.dmg"
    trap 'rm -rf "$STAGE"; rm -f "$HYBRID"' EXIT
    hdiutil makehybrid -hfs -hfs-volume-name PeerLink -o "$HYBRID" "$STAGE"
    hdiutil convert "$HYBRID" -format UDZO -ov -o "$DMG"
fi
hdiutil verify "$DMG"
ditto -c -k --sequesterRsrc --keepParent "$APP" "${DMG%.dmg}.zip"
echo "Local prototype: $DMG"
