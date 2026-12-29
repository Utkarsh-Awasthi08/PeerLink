#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=154
SHA=a2bcdda93578c82452ceb6e49d54a2746e1bcb4caf7c2fa601ffac8028b58c16
ZIP=".build/vendor/WebRTC-M${VERSION}.xcframework.zip"
mkdir -p .build/vendor Vendor
if [[ ! -f "$ZIP" ]] || [[ "$(shasum -a 256 "$ZIP" | awk '{print $1}')" != "$SHA" ]]; then
  curl --fail --location --retry 2 --connect-timeout 30 --max-time 900 --output "$ZIP.tmp" \
    "https://github.com/stasel/WebRTC/releases/download/${VERSION}.0.0/WebRTC-M${VERSION}.xcframework.zip"
  mv "$ZIP.tmp" "$ZIP"
fi
echo "$SHA  $ZIP" | shasum -a 256 -c -
TMP="$(mktemp -d ".build/vendor/unpack.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
ditto -x -k "$ZIP" "$TMP"
test -f "$TMP/WebRTC.xcframework/Info.plist"
rm -rf Vendor/WebRTC.xcframework
mv "$TMP/WebRTC.xcframework" Vendor/
echo "Pinned native WebRTC installed."
