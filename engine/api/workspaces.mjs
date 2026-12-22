import { rollbackRestore } from './history.mjs'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { check, directory, key, safe } from './fs.mjs'

// Frozen trees have 0500 directories. Never chmod through a link.
function discard(target) {
  const st = fs.lstatSync(target, { throwIfNoEntry:false })
  if (!st) return
  if (!st.isDirectory()) return fs.unlinkSync(target)
  fs.chmodSync(target, 0o700)
  for (const child of fs.readdirSync(target)) discard(path.join(target, child))
  fs.rmdirSync(target)
}

function journal(dir, record) {
  const temp = safe(dir, 'journal.tmp')
  fs.writeFileSync(temp, JSON.stringify(record), {flush:true, flag:'wx'})
  fs.renameSync(temp, safe(dir,'journal.json'))
}

function validateProjects(projects) {
  check(Array.isArray(projects) && projects.every(item => item &&
    Object.getPrototypeOf(item) === Object.prototype && Object.keys(item).length > 0))
}

export class Workspaces {
  constructor(home) {
    this.home = fs.realpathSync(home)
    this.root = directory(this.home, 'workspaces')
    this.data = directory(this.home, '.pocketlab')
    this.db = new DatabaseSync(safe(this.data, 'pocketlab.sqlite'))
    this.db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, meta TEXT NOT NULL); CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, value TEXT NOT NULL)")
    this.db.exec('PRAGMA foreign_keys=ON')
    for (const name of fs.readdirSync(this.data)) {
      if (name.startsWith('restore-')) {
        const stage = path.join(this.data, name)
        if (fs.lstatSync(stage).isDirectory()) {
          const file = safe(stage, 'journal.json')
          if (fs.existsSync(file)) {
            const record = JSON.parse(fs.readFileSync(file, 'utf8'))
            this.get(record.id)
            rollbackRestore(stage, safe(this.root, record.id), record)
          }
        }
        discard(stage)
        continue
      }
      if (!/^(?:staging|deleted)-/.test(name)) continue
      const dir = path.join(this.data,name)
      if (fs.lstatSync(dir).isDirectory()) {
        const journal = safe(dir,'journal.json')
        if (fs.existsSync(journal)) {
          const { ids, apps = [] } = JSON.parse(fs.readFileSync(journal,'utf8'))
          for (const id of ids) {
            const exists = this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(key(id))
            if (name.startsWith('staging-')) {
              if (!exists && !fs.existsSync(safe(dir,id))) discard(safe(this.root,id))
            } else if (exists) {
              const paths = this.targets(id, apps)
              paths.forEach((file,i) => {
                const src = safe(dir,String(i))
                if (fs.existsSync(src)) fs.renameSync(src,file)
              })
            }
          }
        }
      }
      discard(dir)
    }
  }
  targets(id, apps) {
    return [safe(this.root,key(id)), safe(this.data,'snapshots/'+id),
      ...apps.map(app => safe(this.home,'miniapps/'+key(app)))]
  }
  setting(k) {
    const row = this.db.prepare('SELECT value FROM settings WHERE k=?').get(k)
    return row && JSON.parse(row.value)
  }
  set(k, v) {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(k, JSON.stringify(v))
  }
  list() {
    return { schema: 2, ...this.setting('library'), activeProjectId: this.setting('active'),
      projects: this.db.prepare('SELECT meta FROM projects').all().map(row => JSON.parse(row.meta)) }
  }
  get(id) {
    const row = this.db.prepare('SELECT meta FROM projects WHERE id=?').get(key(id))
    check(row, 404, 'Workspace not found')
    return JSON.parse(row.meta)
  }
  resolve(id) {
    this.get(id)
    const root = safe(this.root, id)
    check(fs.statSync(root).isDirectory(), 404)
    return root
  }
  // No await between BEGIN and COMMIT. Only directories created by this
  // transaction can be removed on rollback, including a partially written one.
  create(input, migrate = false) {
    if (migrate && this.setting('migration')) {
      if (input.projects !== undefined) validateProjects(input.projects)
      return this.setting('migration')
    }
    if (migrate && input.projects === undefined) {
      const legacy = ['.ios/pocketlab-legacy.json','PocketLab-projects.json'].map(n => safe(this.home, n)).find(p => fs.existsSync(p))
      check(legacy, 404)
      input = JSON.parse(fs.readFileSync(legacy, 'utf8'))
    }
    const projects = migrate ? input.projects : [input]
    validateProjects(projects)
    const projectIds = [], moved = []
    const stage = directory(this.data, 'staging-' + randomUUID())
    let result, begun = false
    try {
      this.db.exec('BEGIN IMMEDIATE')
      begun = true
      for (const item of projects) {
        const { files = {}, id: requested, ...meta } = item
        const id = key(requested ?? item.projectId ?? randomUUID())
        const root = safe(stage,id)
        check(!fs.existsSync(safe(this.root,id)) && !fs.existsSync(root), 409, 'Workspace exists')
        fs.mkdirSync(root)
        projectIds.push(id)
        check(files && typeof files === 'object' && !Array.isArray(files))
        for (const [name, content] of Object.entries(files)) {
          check(typeof content === 'string')
          const file = safe(root, name)
          fs.mkdirSync(path.dirname(file), { recursive: true })
          fs.writeFileSync(file, content, { flag: 'wx', flush: true })
        }
        this.db.prepare('INSERT INTO projects VALUES(?,?)').run(id, JSON.stringify({ name: id, ...meta, id }))
      }
      const activeProjectId = migrate ? input.activeProjectId ?? input.active ?? projectIds[0] : projectIds[0]
      check(!projectIds.length || projectIds.includes(activeProjectId))
      this.set('active', activeProjectId ?? null)
      result = { projectIds, activeProjectId }
      if (migrate) {
        this.set('library', { options: input.options, skills: input.skills })
        this.set('migration', result)
      }
      journal(stage,{ids:projectIds})
      for (const id of projectIds) {
        const dest = safe(this.root,id)
        fs.renameSync(safe(stage,id), dest)
        moved.push(dest)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      if (begun) try { this.db.exec('ROLLBACK') } catch {}
      for (const file of moved) discard(file)
      throw error
    } finally { discard(stage) }
    return migrate ? result : this.get(result.activeProjectId)
  }
  update(id, patch) {
    check(!('files' in patch))
    const result = { ...this.get(id), ...patch, id }
    this.db.prepare('UPDATE projects SET meta=? WHERE id=?').run(JSON.stringify(result), id)
    if (patch.active) this.set('active', id)
    return result
  }
  remove(id, miniapps = []) {
    const root = this.resolve(id)
    const apps = miniapps.map(file => path.basename(file))
    const paths = this.targets(id, apps)
    const trash = directory(this.data,'deleted-' + randomUUID())
    const moved = []
    let attached = false, begun = false
    try {
      journal(trash,{ids:[id], apps})
      const sessions = safe(this.data, 'sessions.sqlite')
      if (fs.existsSync(sessions)) {
        this.db.prepare('ATTACH DATABASE ? AS agent').run(sessions)
        attached = true
      }
      this.db.exec('BEGIN IMMEDIATE')
      begun = true
      paths.forEach((src,i) => {
        if (i && !fs.existsSync(src)) return
        const dst = safe(trash,String(i))
        fs.renameSync(src,dst)
        moved.push([src,dst])
      })
      if (attached) this.db.prepare('UPDATE agent.session SET time_deleted=? WHERE directory=? AND time_deleted IS NULL')
        .run(Date.now(),root)
      this.db.prepare('DELETE FROM projects WHERE id=?').run(id)
      if (this.setting('active') === id) this.set('active', this.list().projects[0]?.id ?? null)
      this.db.exec('COMMIT')
    } catch (e) {
      if (begun) try { this.db.exec('ROLLBACK') } catch {}
      for (const [src,dst] of moved.reverse()) fs.renameSync(dst,src)
      discard(trash)
      throw e
    } finally {
      if (attached) this.db.exec('DETACH DATABASE agent')
    }
    discard(trash)
    return { ok: true }
  }
}
