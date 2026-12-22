import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import core from './zcode-core.cjs'
import { check, safe } from '../api/fs.mjs'
import { shellEnv, shellSelection, IosCredentialAdapter, IosExecutionAdapter, IosFileSystemAdapter } from './ios-adapters.mjs'

const noSeeds = { signal: new AbortController().signal, async prepare() { return [] }, resolvePlugins: resolve => resolve(), invalidate() {}, async dispose() {} }
const plugins = { async discoverPlugins() { return { plugins: [], diagnostics: [], commandRoots: [], hooks: {}, mcpServers: {}, skillRoots: [] } } }

function registry({ providerId, modelId }, profile) {
  const p = core.provider
  const config = new p.ProviderConfig({
    access: new p.ApiKeyAccessConfig({ apiKey: profile.apiKey ?? 'local' }),
    api: new p.ProviderApiConfig({ type: profile.apiFormat ?? 'openai-chat-completions',
      baseUrl: profile.baseURL ?? 'https://unconfigured.invalid/v1' }),
    builtinModelIds: [modelId], personalModelIds: [], enabled: true, visibility: 'visible',
  })
  const model = new p.ModelConfig({ enabled: true, visibility: 'visible',
    properties: new p.ModelPropertiesConfig({
      contextWindow: profile.contextWindow ?? 128000, requiresMfjsToolSchema: false,
      inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
      outputFormat: { supportsText: true }, supportsToolCall: true, supportsJsonSchemaOutput: true,
      supportsNativeWebSearch: false, supportsMidConversationSystem: false,
    }),
    optionSpecs: new p.ModelOptionSpecsConfig({ reasoningLevel: { values: ['low'], map: '{}' }, maxOutputTokens: { max: 16384, map: '{"max_tokens":maxOutputTokens}' } }),
  })
  return new p.ProviderRegistry([{ providerId, config, models: [{ modelId, config: model }] }])
}

export function validateMcpName(name) {
  check(typeof name === 'string' && /^[\w.-]+$/.test(name) &&
    !['.','..','__proto__','constructor','prototype','browser-use','computer-use','ios-simulator','android-emulator','node_repl'].includes(name))
}

export function mcpServers(root, servers = {}) {
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => {
    validateMcpName(name)
    const { type, command, args, url } = server
    if (type === 'stdio') {
      check(command === 'node' && Array.isArray(args) && args.every(a => typeof a === 'string') &&
        /\.[cm]?js$/.test(args[0]) && !args[0].startsWith('-'), 400, 'Only Node JS stdio servers are supported')
      const file = safe(root, args[0])
      return [name, { type, command: 'node', args: [file, ...args.slice(1)], protocolVersion: 'legacy', cwd: root }]
    }
    check(['http','sse'].includes(type) && /^https?:\/\//.test(url) && !new URL(url).username && !new URL(url).password)
    return [name, { type, url }]
  }))
}

// Only known inspection tools may inherit automatic approval. Unknown tools,
// including newly registered MCP tools, fail closed in plan mode.
const inspection = new Set(['Read','Glob','Grep','TodoRead','AskUserQuestion'])
function enforceMobilePolicy(app, mode) {
  if (mode === 'build') return
  const policy = app.runtime.permissionService
  const evaluate = policy.checkPermission.bind(policy)
  policy.checkPermission = (request, ...args) => {
    const result = evaluate(request, ...args)
    if (result.decision === 'deny') return result
    const capability = policy.resolveCapability(request, args[0])
    if (inspection.has(request.toolName) && capability.readOnly && !capability.destructive &&
        !request.serverName && !request.mcpServerName && !args[0]?.serverName &&
        !capability.permissionName?.startsWith('mcp')) return result
    if (mode === 'plan') return policy.deny(request, result, 'pocketlab.plan', 'This session is read-only')
    return { ...policy.ask(request, result, 'pocketlab.guarded', 'Approve this tool call once'), approvalMode:'user-once' }
  }
}

export class PocketLabZCodeHost {
  sessions = new Map()
  opening = Promise.resolve()
  queued = 0
  static async open({ home, pool, modelAdapter, credentialFile, providerRegistry }) {
    core.setIosHome(home)
    const host = new PocketLabZCodeHost()
    const data = path.join(home, '.pocketlab')
    const env = { ...shellEnv(home), ZCODE_STORAGE_DIR: path.join(home, '.zcode'), ZCODE_DATA_BASE_DIR: path.join(home, '.zcode'),
      ZCODE_MODEL_TELEMETRY_ENABLED: 'false', ...new IosCredentialAdapter(credentialFile).environment() }
    const dbPath = path.join(data, 'sessions.sqlite')
    const store = await core.SqliteSessionStore.open({ dbPath })
    let modes
    try {
      modes = new DatabaseSync(dbPath)
      modes.exec('CREATE TABLE IF NOT EXISTS pocketlab_modes (id TEXT PRIMARY KEY, mode TEXT NOT NULL)')
    } catch (error) {
      modes?.close()
      await store.close()
      throw error
    }
    return Object.assign(host, { modes, pool, env, home, dbPath, store, modelAdapter, providerRegistry })
  }
  validateMcpName(name) { validateMcpName(name) }
  list(directory) { return core.listZCodeSessions({ directory, sessionStore: this.store }) }
  skills(workingDirectory) {
    return core.listZCodeSkills({ env: this.env, workingDirectory, skipUserConfig: true, pluginPreparation: noSeeds, pluginDiscovery: plugins })
  }
  get(id) {
    const session = this.sessions.get(id)
    check(session, 404, 'Session is not open')
    session.lastUsed = Date.now()
    return session
  }
  async create(directory, request = {}) {
    // Serialize admission, eviction and resume so two requests cannot open
    // the same session, or reserve the last slot simultaneously.
    check(!this.closing && this.queued < 32, 429)
    this.queued++
    const job = this.opening.then(() => this.openSession(directory, request))
    this.opening = job.catch(() => {})
    try { return await job } finally { this.queued-- }
  }
  async openSession(directory, { sessionId, profile, servers, title, mode } = {}) {
    const previous = this.sessions.get(sessionId)
    if (mode === undefined) {
      const savedMode = sessionId && this.modes.prepare('SELECT mode FROM pocketlab_modes WHERE id=?').get(sessionId)?.mode
      mode = savedMode === 'plan' ? 'plan' : 'guarded'
    }
    check(['plan','guarded','build'].includes(mode))
    profile ??= previous?.profile ?? {}
    servers ??= previous?.servers
    const configuredServers = mcpServers(directory, servers)
    // Do not pass executable server definitions to the runtime, even during resume.
    const mcp = mode === 'plan' ? {} : configuredServers
    const saved = sessionId && await this.store.getSession(sessionId)
    if (sessionId) {
      check(saved && saved.directory === directory && !saved.time?.deleted, 404)
      if (previous) {
        check(!previous.running,409)
        await this.release(sessionId)
      }
    }
    const idle = [...this.sessions].filter(([,s]) => !s.running && !s.releasing &&
      ![...s.execution.tasks.values()].some(task => task.state.status === 'running'))
      .sort((a,b) => a[1].lastUsed - b[1].lastUsed)
    for (const [id,state] of idle) {
      if (this.sessions.size < 16 && Date.now() - state.lastUsed < 900000) break
      if (!state.running) await this.release(id)
    }
    check(this.sessions.size < 16, 429, 'Session limit reached')
    const modelSelection = { providerId: profile.providerId ?? 'pocketlab', modelId: profile.modelId ?? 'local', options: { reasoningLevel: 'low' } }
    const state = { directory, profile, servers, mode, lastUsed:Date.now(), configured: Boolean(profile.baseURL || this.modelAdapter || this.providerRegistry) }
    const broker = core.createManualPermissionBroker({ onRequest: request =>
      state.emit?.({ type: 'permission.request', sessionId: state.app.sessionId, payload: request }) })
    const execution = new IosExecutionAdapter(this.pool, directory, [directory], this.home)
    const env = this.env
    // PocketLab guarded means per-call consent. Upstream guarded auto-runs
    // ordinary writes, while build consults the manual broker for side effects.
    const runtimeMode = mode === 'guarded' ? 'build' : mode
    const app = await core.createZCodeApp({
      env, sessionId, resume: !!sessionId, platform: 'ios', skipUserConfig: true,
      sessionStore: this.store, permissionBroker: broker, officialPluginRoots: [], pluginPreparation: noSeeds, pluginDiscovery: plugins,
      projectConfigPath: path.join(this.home, '.pocketlab', 'host-config.json'),
      providerRegistry: this.providerRegistry ?? registry(modelSelection, profile),
      modelAdapter: this.modelAdapter ?? core.createModelAdapter({ env,
        executionConfig: core.createRuntimeAiSdkModelExecutionConfig(env) }),
      resolveInitialBashShellSelection: async () => shellSelection,
      executionPort: execution, fileSystemPort: new IosFileSystemAdapter(directory),
      runtimeConfig: { workingDirectory: directory, mode:runtimeMode, modelSelection, modelStreaming: 'on',
        subagents: { enabled: true, alwaysBackground: false, builtInModelInheritParent: ['general-purpose','Explore'] }, titleGeneration: { enabled: false }, hooks: { enabled: false, events: {} }, dynamicWorkflowEnabled: false,
        runtimeFeatures: { nodeRepl: false, computerUse: false, browserUse: false },
        mcp: { enabled: !!Object.keys(mcp).length, servers: mcp } },
    })
    Object.assign(state, { app, broker, execution })
    try {
      if (sessionId) await app.resume()
      else await app.runtime.ensureSessionPersistedForExternalActivity(title || 'PocketLab')
      if (sessionId || runtimeMode === 'plan') await app.setMode(runtimeMode)
      enforceMobilePolicy(app, mode)
      this.modes.prepare('INSERT OR REPLACE INTO pocketlab_modes VALUES (?,?)').run(app.sessionId, mode)
      this.sessions.set(app.sessionId, state)
      return app.sessionId
    } catch (e) { await app.close(); throw e }
  }
  async turn(id, prompt, emit, signal) {
    const state = this.get(id)
    check(state.configured, 409, 'A model endpoint is required')
    check(!state.running && !state.releasing, 409, 'Turn already running')
    check(typeof prompt === 'string' && prompt.trim())
    const controller = new AbortController()
    state.controller = controller
    state.emit = emit
    try {
      state.running = state.app.submitPrompt(prompt, {
        abortSignal: AbortSignal.any([controller.signal, signal].filter(Boolean)),
        async onEvent(event) {
          const projected = core.mapSessionEventForProtocol(event)
          if (projected) await emit(projected)
        },
      })
      return await state.running
    } finally {
      state.controller = state.running = state.emit = undefined
    }
  }
  permission(id, requestId, decision) {
    check(['allow','deny'].includes(decision))
    check(this.get(id).broker.resolvePermission(requestId, { decision }), 404)
    return { ok: true }
  }
  cancel(id) {
    this.get(id).controller?.abort()
    return { ok: true }
  }
  async release(id) {
    const state = this.get(id)
    return state.releasing ??= (async () => {
      this.cancel(id)
      await state.running?.catch(() => {})
      try { await Promise.allSettled([state.execution.close(), state.app.close()]) }
      finally { this.sessions.delete(id) }
    })()
  }
  async releaseDirectory(directory) {
    await this.opening
    await Promise.all([...this.sessions].filter(([,s]) => s.directory === directory).map(([id]) => this.release(id)))
  }
  async delete(id) {
    if (this.sessions.has(id)) await this.release(id)
    check(await this.store.getSession(id), 404)
    await this.store.softDeleteSession(id)
    this.modes.prepare('DELETE FROM pocketlab_modes WHERE id=?').run(id)
    return { ok: true }
  }
  async close() {
    this.closing = true
    try {
      await this.opening
      await Promise.allSettled([...this.sessions.keys()].map(id => this.release(id)))
    } finally { this.modes.close(); await this.store.close() }
  }
}
