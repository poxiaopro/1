import { parentPort, workerData } from 'node:worker_threads'
import { installSegmenter } from './runtime/intl-segmenter.mjs'
import { installTextDecoder } from './runtime/text-decoder.mjs'

function binding(name) {
  try { return process._linkedBinding(name) } catch { return undefined }
}

function boot({ workspaceRoot }) {
  installSegmenter()
  installTextDecoder()
  const root = binding('dsh_root')
  const git = binding('dsh_git')
  const dshRootReady = root?.virtual(root.real(workspaceRoot)) === workspaceRoot
  const dshGitReady = typeof git?.run === 'function' && git.libgit2 === '1.9.7'
  if (dshGitReady) git.configure({ home: process.env.HOME })
  const jitless = process.execArgv.includes('--jitless') ||
    String(process.config.variables.node_v8_options).includes('--jitless') ||
    Number(process.config.variables.v8_enable_lite_mode) === 1
  parentPort.on('message', message => {
    if (message?.type === 'stop') return parentPort.close()
    if (message?.type === 'health') {
      parentPort.postMessage({ type: 'health', id: message.id, jitless, dshRootReady, dshGitReady })
    }
  })
  parentPort.postMessage({ type: 'ready' })
}

if (parentPort) boot(workerData)
