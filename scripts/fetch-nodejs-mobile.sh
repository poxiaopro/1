#!/usr/bin/env bash
# Verify the upstream release before making the app-specific framework copy.
set -euo pipefail
inputs="5e64b3d8"
sha256="f0d6932e6d1037c4923e3c333b00e38ec1821e32c1ff33a1353657db50771716"
root="$(cd "$(dirname "$0")/.." && pwd)"
dir="$root/vendor/nodejs-mobile"
version="$(sed -n 's/^version="\(.*\)"$/\1/p' "$root/scripts/build-nodejs-mobile.sh")"

# What the framework is built from.
current="$(shasum -a 256 "$root/scripts/build-nodejs-mobile.sh" | cut -c1-8)"
tag="nodejs-mobile-$version-$current"

# The copy the app links: the same framework, bound to DshRoot.
root_it() {
  rm -rf "$dir/rooted"
  mkdir -p "$dir/rooted"
  cp -R "$dir/ios/NodeMobile.xcframework" "$dir/rooted/"
  for binary in "$dir"/rooted/NodeMobile.xcframework/*/NodeMobile.framework/NodeMobile; do
    install_name_tool -change /usr/lib/libSystem.B.dylib @rpath/DshRoot.framework/DshRoot "$binary" 2>/dev/null
    plutil -replace CFBundleIdentifier -string dev.pocketlab.runtime.nodemobile "$(dirname "$binary")/Info.plist"
    codesign --force --sign - --timestamp=none "$(dirname "$binary")"
  done
  echo "NodeMobile.xcframework $version ready: $dir/ios, $dir/rooted"
}

if [ "$current" != "$inputs" ] || [ "$version" != "24.24.0" ]; then
  echo "NodeMobile recipe does not match the pinned release" >&2
  exit 1
fi

zip="$dir/$tag.zip"
mkdir -p "$dir"
if [ -f "$zip" ] && ! echo "$sha256  $zip" | shasum -a 256 -c -; then
  echo "Removing corrupt cache: $zip" >&2
  rm -f "$zip"
fi
if [ ! -f "$zip" ]; then
  curl -fL --retry 3 -o "$zip.part" "https://github.com/imsai-sh/fish-pocket/releases/download/$tag/nodejs-mobile-ios.zip"
  if ! echo "$sha256  $zip.part" | shasum -a 256 -c -; then
    rm -f "$zip.part"
    exit 1
  fi
  mv "$zip.part" "$zip"
fi
rm -rf "$dir/ios"
ditto -x -k "$zip" "$dir/ios"
root_it
