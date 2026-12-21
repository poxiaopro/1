#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/ios/build/nodejs-project"
cd "$root/engine"
if [ "${1:-}" != --installed ]; then
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund
fi
node -e 'for (const [dir,pkg] of Object.entries(require("./package-lock.json").packages)) {
  if (dir && require("./"+dir+"/package.json").version !== pkg.version) throw Error("Version mismatch: "+dir)
}'
rm -rf "$out"
mkdir -p "$out/node_modules" "$out/notices"
cp main.mjs boot.mjs package.json "$out/"
cp -R runtime "$out/"
# Only the decoder and its buffer helper ship. No test fixtures or host addons.
for module in iconv-lite safer-buffer; do
  cp -R "node_modules/$module" "$out/node_modules/"
done
find "$out/node_modules" -type f \( -name '*.d.ts' -o -name '*.md' -o -name 'tests.js' -o -name '*.map' \) -delete
if find "$out" \( -type l -o -name '*.node' -o -name '*.dylib' -o -name '*.wasm' \) | grep .; then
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
node --input-type=module -e "import {TextDecoder} from './runtime/text-decoder.mjs'; if(new TextDecoder('gbk').decode(Uint8Array.of(0xd6,0xd0))!=='中') process.exit(1)"
echo "Node engine ready: $out"
