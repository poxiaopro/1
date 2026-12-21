import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const addon = fileURLToPath(new URL('../../vendor/libgit2/macos/dsh_git.node', import.meta.url))
test('host N-API libgit2 initializes a real repository', { skip: !process.env.CI && !existsSync(addon) }, async t => {
  const git = createRequire(import.meta.url)(addon)
  assert.equal(git.libgit2, '1.9.7')
  const cwd = mkdtempSync(join(tmpdir(), 'pocketlab-git-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  git.configure({ home: cwd })
  const result = await git.run('init', ['path=' + cwd, 'branch=main'], { cwd })
  assert.equal(JSON.parse(result.json).reinit, false)
  assert.ok(existsSync(join(cwd, '.git/HEAD')))

  await t.test('invalid N-API values throw synchronously and cancel outlives either result', async () => {
    for (const args of [[], ['status'], [42, []], ['status', {}], ['status', [null]],
      ['status', ['x\0y']], ['status', [], null], ['status', [], []], ['status', [], { cwd: 42 }]]) {
      assert.throws(() => git.run(...args))
    }
    assert.throws(() => git.run('status', [], { get cwd() { throw Error('getter') } }), /getter/)
    const success = git.run('discover', [], { cwd })
    const failure = git.run('unknown', [], { cwd })
    const cancel = success.cancel
    await Promise.all([success, assert.rejects(failure, { code: 'usage' })])
    for (let i = 0; i < 1000; i++) { cancel(); failure.cancel() }
    for (const op of ['apply', 'cat', 'ls-tree', 'mv', 'checkout', 'merge', 'branch-create',
      'branch-rename', 'tag', 'stash', 'remote', 'config', 'worktree', 'clone', 'ls-remote']) {
      await assert.rejects(git.run(op, [], { cwd }), { code: 'usage' })
    }
  })

  await t.test('mv rejects traversal and symlink parents before modifying either path', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'pocketlab-outside-'))
    t.after(() => rmSync(outside, { recursive:true, force:true }))
    const source = join(cwd, 'source')
    writeFileSync(source, 'kept')
    await git.run('add', ['path=source'], { cwd })
    symlinkSync(outside, join(cwd, 'out'))
    for (const target of ['../'+outside.split('/').pop()+'/moved', 'out/moved', join(outside, 'moved'), 'a/../../x', '.git/HEAD']) {
      await assert.rejects(git.run('mv', ['from=source', 'to='+target, 'force=1'], { cwd }), { code:'usage' })
      assert.equal(readFileSync(source, 'utf8'), 'kept')
      assert.ok(!existsSync(join(outside, 'moved')))
    }
    await assert.rejects(git.run('mv', ['from=out/f', 'to=x'], { cwd }), { code:'usage' })
    mkdirSync(join(cwd, 'sub'))
    await git.run('mv', ['from=source', 'to=sub/ok'], { cwd })
    assert.equal(readFileSync(join(cwd, 'sub/ok'), 'utf8'), 'kept')
  })

  await t.test('cat and escaped diff output enforce 8 MiB', async () => {
    const file = join(cwd, 'sub/ok')
    writeFileSync(file, Buffer.alloc((8 << 20) + 1))
    const [oid] = JSON.parse((await git.run('hash-object', ['write=1', 'path='+file], { cwd })).json)
    await assert.rejects(git.run('cat', ['spec='+oid], { cwd }), { code:'limit' })
    writeFileSync(file, '"'.repeat(5 << 20) + '\n')
    await assert.rejects(git.run('diff', ['patch=1', 'text=1'], { cwd }), { code:'limit' })
  })

  await t.test('log defaults to 500 and clamps to 5000', async () => {
    const history = mkdtempSync(join(tmpdir(), 'pocketlab-history-'))
    t.after(() => rmSync(history, { recursive:true, force:true }))
    await git.run('init', ['path='+history, 'branch=main'], { cwd:history })
    const input = Array.from({length:5001}, (_, i) =>
      'commit refs/heads/main\ncommitter Test <test@example.org> '+(1700000000+i)+' +0000\ndata 1\nx\n\n').join('')
    execFileSync('git', ['fast-import','--quiet'], { cwd:history, input,
      env:{ PATH:process.env.PATH, HOME:history, GIT_CONFIG_NOSYSTEM:'1' } })
    for (const [args, count] of [[[],500], [['max=-1'],500], [['max=0'],0], [['max=5001'],5000]]) {
      assert.equal(JSON.parse((await git.run('log', args, { cwd:history })).json).length, count)
    }
  })
})

test('native git uses independent cancel lifetime and bounded writers', () => {
  const source = name => readFileSync(new URL('../../native/git/'+name, import.meta.url), 'utf8')
  const addonSource = source('addon.c')
  assert.match(source('dsh_git.h'), /_Atomic int cancelled;/)
  assert.match(addonSource, /napi_add_finalizer\(env, fn, j->cancel, finalize_cancel/)
  assert.match(addonSource, /atomic_fetch_sub_explicit/)
  assert.match(addonSource, /atomic_store_explicit/)
  assert.doesNotMatch(addonSource, /cancel, t, &fn/)
  const repo = source('ops_repo.c')
  assert.match(repo, /move_parent\(root, from,[\s\S]*move_parent\(root, to,[\s\S]*renameat\(/)
  assert.match(repo, /git_odb_read_header[\s\S]*size > OUTPUT_LIMIT[\s\S]*bounded_peel[\s\S]*git_odb_read\(/)
  const catBlock = repo.slice(repo.indexOf('static int cat_id('), repo.indexOf('static int op_ls_tree('))
  assert.doesNotMatch(catBlock, /git_object_peel\(/)
  const history = source('ops_history.c')
  assert.match(history, /arg_int\(j, "max", 500\)[\s\S]*max > 5000/)
  assert.match(history, /git_odb_read_header\(&obj_size, &obj_type, odb, &oid\)[\s\S]*obj_size > OUTPUT_LIMIT[\s\S]*git_commit_lookup/)
  assert.match(history, /j->out.limit = OUTPUT_LIMIT[\s\S]*git_diff_print/)
})
