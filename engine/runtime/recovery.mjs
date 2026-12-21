import fs from 'node:fs'
import { join } from 'node:path'

export function controlFiles(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const state = join(directory, 'engine.json')
  const request = join(directory, 'recovery-request.json')
  const claimed = request + '.processing'
  return {
    publish({ port, startedAt, mac }) {
      // Never follow a leftover temporary symlink.
      const temp = state + '.tmp'
      try { fs.unlinkSync(temp) } catch (error) { if (error.code !== 'ENOENT') throw error }
      fs.writeFileSync(temp, JSON.stringify({ port, startedAt, mac }), { mode: 0o600, flag: 'wx' })
      fs.renameSync(temp, state)
    },
    clear() {
      try { fs.unlinkSync(state) } catch (error) { if (error.code !== 'ENOENT') throw error }
    },
    takeRestart(generation) {
      // An atomic claim cannot unlink a newer request delivered during parsing.
      try { fs.renameSync(request, claimed) } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
      }
      try {
        const entry = fs.lstatSync(claimed)
        if (!entry.isFile() || entry.nlink !== 1 || entry.size > 4096) return false
        const body = JSON.parse(fs.readFileSync(claimed, 'utf8'))
        return body?.action === 'restart' && (body.generation == null || body.generation === generation)
      } catch (error) {
        if (error instanceof SyntaxError) return false
        throw error
      } finally {
        if (fs.lstatSync(claimed, {throwIfNoEntry:false})?.isDirectory()) {
          fs.rmSync(claimed, {recursive:true, force:true})
        } else fs.rmSync(claimed, {force:true})
      }
    },
  }
}
