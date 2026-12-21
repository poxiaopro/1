import { registerHooks } from 'node:module'

const shims = new Map([
  ['@vscode/ripgrep', 'ripgrep.mjs'],
  ['node-addon-require-builtin-ios-arm64', 'node-addon-require-builtin-ios-arm64/index.js'],
])
export function installRedirects() {
  registerHooks({ resolve(name, context, next) {
    const file = shims.get(name)
    return file ? { shortCircuit: true, url: new URL('../shims/' + file, import.meta.url).href } : next(name, context)
  } })
}
