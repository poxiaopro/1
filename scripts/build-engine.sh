#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/ios/build/nodejs-project"
cd "$root/engine"
installed=false
skip=false
for arg in "$@"; do
  case "$arg" in
    --installed) installed=true ;;
    --skip-zcode-rebuild) skip=true ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done
if ! "$installed"; then
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund
fi
node -e 'for (const [dir,pkg] of Object.entries(require("./package-lock.json").packages)) {
  if (dir && require("./"+dir+"/package.json").version !== pkg.version) throw Error("Version mismatch: "+dir)
}'
rm -rf "$out"
mkdir -p "$out/node_modules" "$out/notices"
if [ -n "${ZCODE_SOURCE_DIR:-}" ] || ! "$skip" || [ ! -s "$root/build/zcode/sha256" ] || [ ! -s "$root/build/zcode/graph.json" ]; then
  node "$root/scripts/build-zcode-core.mjs"
fi
(cd "$root" && shasum -a 256 -c build/zcode/sha256)
cp main.mjs boot.mjs relay.mjs package.json "$out/"
cp -R runtime api shims zcode "$out/"
node "$root/scripts/stage-runtime.mjs" "$out"
# Decoder and buffer helper only. Do not recursively stage host dependencies.
for module in iconv-lite safer-buffer; do
  cp -R "node_modules/$module" "$out/node_modules/"
done
find "$out/node_modules" -type f \( -name '*.d.ts' -o -name '*.md' -o -name 'tests.js' -o -name '*.map' \) -delete
if find "$out" \( -type l -o -name '*.node' -o -name '*.dylib' -o -name '*.wasm' -o -name '*.so' -o -name '*.a' -o -name '*.exe' -o -name '*.py' \) | grep .; then
  echo "Unexpected executable dependency in engine" >&2
  exit 1
fi
cp "$root/native/LICENSE-MIT" "$out/notices/runtime.txt"
node_license="$root/vendor/nodejs-mobile/ios/LICENSE"
git_license="$root/vendor/libgit2/libgit2-1.9.7/COPYING"
[ -s "$node_license" ] || { echo "Missing NodeMobile license: $node_license" >&2; exit 1; }
[ -s "$git_license" ] || { echo "Missing libgit2 license: $git_license" >&2; exit 1; }
cp "$node_license" "$out/notices/node.txt"
cp "$git_license" "$out/notices/libgit2.txt"
cd "$out"
node --check main.mjs
node --check boot.mjs
node --input-type=module -e "import './api/index.mjs'; import {createZCodeApp} from './zcode/zcode-core.cjs'; if(typeof createZCodeApp!=='function') process.exit(1)"
node --input-type=module -e "import {TextDecoder} from './runtime/text-decoder.mjs'; if(new TextDecoder('gbk').decode(Uint8Array.of(0xd6,0xd0))!=='中') process.exit(1)"
echo "Node engine ready: $out"
