import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const dest = join(root, 'ios/PocketLab/Resources/WebUI')
execFileSync(process.execPath, ['ui-build.mjs','--ios'], { cwd: join(root, 'Device'), stdio: 'inherit' })
rmSync(dest, { recursive: true, force: true })
mkdirSync(dest, { recursive: true })
// studio.html inlines the JS, CSS, icons and terminal Worker.
for (const name of ['studio.html', 'Components.txt']) {
  copyFileSync(join(root, 'dist/device', name), join(dest, name))
}
for (const name of ['LICENSE', 'NOTICE.md']) {
  copyFileSync(join(root, 'legacy/Engine/upstream', name), join(dest, name))
}
console.log('WebUI ready:', dest)
