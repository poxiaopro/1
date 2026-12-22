#!/usr/bin/env bash
# Only the separate disposable copy ever receives an ad-hoc signature.
set -euo pipefail
app="${RUNNER_TEMP:?}/DerivedData/Build/Products/Release-iphoneos/PocketLab.app"
out="${GITHUB_WORKSPACE:?}/PocketLab-1.0.0-unsigned.ipa"
scratch="$(mktemp -d "$RUNNER_TEMP/pocketlab.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
rootID='@rpath/DshRoot.framework/DshRoot'
nodeID='@rpath/NodeMobile.framework/NodeMobile'
system='/usr/lib/libSystem.B.dylib'
main="$app/PocketLab"
root="$app/Frameworks/DshRoot.framework/DshRoot"
node="$app/Frameworks/NodeMobile.framework/NodeMobile"
fail() { echo "$*" >&2; exit 1; }

check_layout() {
  local dir="$1" unexpected
  plutil -lint "$dir/Info.plist"
  test "$(plutil -extract CFBundleIdentifier raw "$dir/Info.plist")" = dev.pocketlab.app
  test "$(plutil -extract CFBundleIdentifier raw "$dir/Frameworks/NodeMobile.framework/Info.plist")" = dev.pocketlab.runtime.nodemobile
  test "$(plutil -extract CFBundleIdentifier raw "$dir/Frameworks/DshRoot.framework/Info.plist")" = dev.pocketlab.runtime.dshroot
  test -s "$dir/WebUI/studio.html"
  test -s "$dir/Runtime/miniapp-sucrase.js"
  test -s "$dir/SDK/miniapp-sdk.js"
  test -s "$dir/nodejs-project/main.mjs"
  test -s "$dir/nodejs-project/boot.mjs"
  test -s "$dir/nodejs-project/node_modules/iconv-lite/package.json"
  test ! -e "$dir/Frameworks/Libgit2.framework"
  unexpected="$(find "$dir" \( -name '*.appex' -o -name PlugIns -o -name Watch -o -name '*.mobileprovision' \
    -o -name _CodeSignature -o -name Headers -o -name Modules -o -name '*.node' -o -name '*.a' \
    -o -name '*.framework' ! -name DshRoot.framework ! -name NodeMobile.framework \) -print)"
  [ -z "$unexpected" ] || fail "Unexpected app content: $unexpected"
  plutil -p "$dir/Info.plist" > "$scratch/info"
  if grep -E 'DshAppGroup|NSHealth|NSHomeKit|NSSupportsLiveActivities|UIBackgroundModes' "$scratch/info"; then
    fail "Unexpected capability"
  fi
}

check_machos() {
  local dir="$1" mode="$2" binary kind count=0
  find "$dir" -type f -print0 > "$scratch/files"
  while IFS= read -r -d '' binary; do
    kind="$(file -b "$binary")"
    [[ "$kind" == *Mach-O* ]] || continue
    count=$((count + 1))
    case "${binary#"$dir"/}" in
      PocketLab|Frameworks/DshRoot.framework/DshRoot|Frameworks/NodeMobile.framework/NodeMobile) ;;
      *) fail "Unexpected Mach-O: $binary" ;;
    esac
    test -x "$binary"
    test "$(lipo -archs "$binary")" = arm64
    otool -l "$binary" > "$scratch/commands"
    if [ "$mode" = strip ] && grep -q LC_CODE_SIGNATURE "$scratch/commands"; then
      codesign --remove-signature "$binary"
      otool -l "$binary" > "$scratch/commands"
    fi
    # LC_BUILD_VERSION: PLATFORM_IOS is 2. Require exactly one device
    # record, and compare components (17.0.1 is already too new).
    awk '
      $1=="cmd" { build=($2=="LC_BUILD_VERSION"); if (build) records++ }
      build && $1=="platform" {
        platforms++
        if ($2!="2" && $2!="IOS" && $2!="PLATFORM_IOS") bad=1
      }
      build && $1=="minos" {
        versions++
        if ($2 !~ /^[0-9]+(\.[0-9]+)?(\.[0-9]+)?$/) bad=1
        split($2, v, /\./)
        if (v[1]+0 > 17 || (v[1]+0 == 17 && (v[2]+0 || v[3]+0))) bad=1
      }
      END { exit (bad || records!=1 || platforms!=1 || versions!=1) }
    ' "$scratch/commands" || fail "Expected PLATFORM_IOS with minos <= 17.0: $binary"
    if grep -q LC_CODE_SIGNATURE "$scratch/commands"; then fail "Still signed: $binary"; fi
  done < "$scratch/files"
  test "$count" -eq 3
}

test -x "$main"
find "$app" -type d \( -name _CodeSignature -o -name Headers -o -name Modules \) -prune -exec rm -rf {} +
check_layout "$app"
check_machos "$app" strip
test "$(otool -D "$root" | tail -1)" = "$rootID"
test "$(otool -D "$node" | tail -1)" = "$nodeID"
otool -L "$node" | awk '{print $1}' > "$scratch/node-links"
grep -Fx "$rootID" "$scratch/node-links"
if grep -F 'libSystem' "$scratch/node-links"; then fail "Node bypasses DshRoot"; fi
otool -l "$root" | awk '$1=="cmd" {reexport=($2=="LC_REEXPORT_DYLIB")} reexport && $1=="name" {print $2}' > "$scratch/reexports"
grep -Fx "$system" "$scratch/reexports"
otool -l "$main" | awk '$1=="cmd" {r=($2=="LC_RPATH")} r && $1=="path" {print $2}' > "$scratch/rpaths"
grep -Fx '@executable_path/Frameworks' "$scratch/rpaths"
otool -L "$main" | awk '{print $1}' > "$scratch/links"
dsh_line="$(awk -v id="$rootID" '$0==id {print NR}' "$scratch/links")"
node_line="$(awk -v id="$nodeID" '$0==id {print NR}' "$scratch/links")"
system_line="$(awk -v id="$system" '$0==id {print NR}' "$scratch/links")"
test -n "$system_line"
test -n "$dsh_line"
test -n "$node_line"
test "$dsh_line" -lt "$node_line"
test "$dsh_line" -lt "$system_line"
if grep -i libgit2 "$scratch/links"; then fail "Expected static libgit2"; fi
nm -gU "$node" > "$scratch/node-exports"
nm -U "$main" > "$scratch/app-symbols"
grep -E '[[:space:]]_node_start$' "$scratch/node-exports"
grep -E '[[:space:]]_git_libgit2_init$' "$scratch/app-symbols"

check="$scratch/ad-hoc/PocketLab.app"
mkdir "$scratch/ad-hoc"
ditto "$app" "$check"
for framework in "$check"/Frameworks/*.framework; do
  codesign --force --sign - --timestamp=none "$framework"
done
codesign --force --sign - --timestamp=none "$check"
codesign --verify --deep --strict --verbose=2 "$check"
rm -rf "$scratch/ad-hoc"

mkdir "$scratch/Payload"
ditto --norsrc --noextattr "$app" "$scratch/Payload/PocketLab.app"
(cd "$scratch" && COPYFILE_DISABLE=1 zip -qry package.ipa Payload)
unzip -tq "$scratch/package.ipa"
unzip -q "$scratch/package.ipa" -d "$scratch/unpacked"
unpacked="$scratch/unpacked/Payload/PocketLab.app"
check_layout "$unpacked"
check_machos "$unpacked" verify
for binary in "$main" "$node" "$root"; do
  cmp "$binary" "$unpacked/${binary#"$app"/}"
done
mv "$scratch/package.ipa" "$out"
cd "$GITHUB_WORKSPACE"
shasum -a 256 "$(basename "$out")" | tee "$out.sha256"
shasum -a 256 -c "$out.sha256"
