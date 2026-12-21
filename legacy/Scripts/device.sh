#!/bin/bash
set -euo pipefail
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
app="$work/Payload/PocketLab.app"
mkdir -p "$work/Payload"
xcodebuild -project PocketLab.xcodeproj -target PocketLab -configuration Release \
  -sdk iphoneos ARCHS=arm64 ONLY_ACTIVE_ARCH=NO \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
  CONFIGURATION_BUILD_DIR="$work/products" OBJROOT="$work/build" build
ditto "$work/products/PocketLab.app" "$app"
plutil -lint "$app/Info.plist"
test "$(plutil -extract CFBundleExecutable raw "$app/Info.plist")" = PocketLab
test "$(plutil -extract CFBundleSupportedPlatforms.0 raw "$app/Info.plist")" = iPhoneOS
test -x "$app/PocketLab"
xcrun lipo -verify_arch arm64 "$app/PocketLab"
xcrun vtool -show-build "$app/PocketLab" | grep -E 'platform[[:space:]]+IOS[[:space:]]*$'
for item in agent.js Orbit.html LICENSE NOTICE.md; do test -s "$app/$item"; done
test ! -e "$app/embedded.mobileprovision"
(cd "$work" && COPYFILE_DISABLE=1 /usr/bin/zip -qry PocketLab-unsigned.ipa Payload)
unzip -tq "$work/PocketLab-unsigned.ipa"
mkdir -p dist
mv "$work/PocketLab-unsigned.ipa" dist/
shasum -a 256 dist/PocketLab-unsigned.ipa
