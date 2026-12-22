import { STOP_MESSAGE } from './runtime/worker-stop.mjs'
import { installWorkerDefaults } from './runtime/worker-defaults.mjs'
import { installChildProcess } from './runtime/child-process.mjs'
import { installRedirects } from './runtime/module-redirects.mjs'
import { useShellWorkers } from './runtime/shell-pool.mjs'
import { installNativeModel } from './runtime/native-model.mjs'
import { createAPI } from './api/index.mjs'
import { dispatch } from './api/transport.mjs'
import { parentPort, workerData } from 'node:worker_threads'
import { installSegmenter } from './runtime/intl-segmenter.mjs'
import { installTextDecoder } from './runtime/text-decoder.mjs'

function binding(name) {
  try { return process._linkedBinding(name) } catch { return undefined }
}

function post(message) {
  try { parentPort.postMessage(message) } catch (e) {
    if (e.code !== 'ERR_CLOSED_MESSAGE_PORT') throw e
  }
}

function boot({ workspaceRoot }) {
  installSegmenter()
  installTextDecoder()
  process.env.ZCODE_RUNTIME_PLATFORM = 'ios'
  process.env.ZCODE_DATA_BASE_DIR = process.env.HOME + '/.zcode'
  process.env.ZCODE_MODEL_TELEMETRY_ENABLED = 'false'
  installWorkerDefaults()
  installChildProcess()
  installRedirects()
  const root = binding('dsh_root')
  const git = binding('dsh_git')
  const dshRootReady = root?.virtual(root.real(workspaceRoot)) === workspaceRoot
  const dshGitReady = typeof git?.run === 'function' && git.libgit2 === '1.9.7'
  if (dshGitReady) git.configure({ home: process.env.HOME })
  const jitless = process.execArgv.includes('--jitless') ||
    String(process.config.variables.node_v8_options).includes('--jitless') ||
    Number(process.config.variables.v8_enable_lite_mode) === 1
  if (workerData.nativeModel) installNativeModel(parentPort)
  const api = createAPI(process.env.HOME, useShellWorkers())
  parentPort.on('message', message => {
    if (message?.type === STOP_MESSAGE) {
      parentPort.close()
      void api.close().catch(() => process.exitCode = 1)
      return
    }
    if (message?.type === 'request') {
      void dispatch(message, api.route).catch(() => message.port.close())
      return
    }
    if (message?.type === 'health') {
      post({ type: 'health', id: message.id, jitless, dshRootReady, dshGitReady })
    }
  })
  post({ type: 'ready' })
}

if (parentPort) boot(workerData)
