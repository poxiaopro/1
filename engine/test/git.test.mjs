import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync, mkdirSync, linkSync, unlinkSync, utimesSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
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

  await t.test('global reads do not create a config file', async () => {
    for (const args of [['action=list'], ['action=get-all','key=user.name']]) {
      const result = await git.run('config',['scope=global','home='+cwd,...args],{cwd})
      assert.deepEqual(JSON.parse(result.json),[])
      assert(!existsSync(join(cwd,'.gitconfig')))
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
    linkSync(source,join(cwd,'hard'))
    await assert.rejects(git.run('mv',['from=source','to=moved'],{cwd}),{code:'usage'})
    unlinkSync(join(cwd,'hard'))
    mkdirSync(join(cwd, 'sub'))
    await git.run('mv', ['from=source', 'to=sub/ok'], { cwd })
    assert.equal(readFileSync(join(cwd, 'sub/ok'), 'utf8'), 'kept')
  })

  await t.test('clone cancellation wins over a transport error', {timeout:10000}, async t => {
    let pending
    const server=createServer((req,res)=>{
      pending.cancel()
      res.writeHead(500).end()
    })
    t.after(()=>server.close())
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const url='http://127.0.0.1:'+server.address().port+'/fixture.git'
    pending=git.run('clone',['url='+url,'path='+join(cwd,'cancelled')],{cwd})
    await assert.rejects(pending,{code:'cancelled',message:'operation cancelled'})
  })

  await t.test('unstored workdir hashes are valid on the worktree side only, including reverse', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plb-workdir-'))
    t.after(()=>rmSync(dir,{recursive:true,force:true}))
    const run = (name,args) => git.run(name,args,{cwd:dir})
    const cli = (args,input) => execFileSync('git',args,{cwd:dir,input,
      env:{PATH:process.env.PATH,HOME:dir,GIT_CONFIG_NOSYSTEM:'1'}}).toString().trim()
    await run('init',['path='+dir,'branch=main'])
    const file=join(dir,'file')
    writeFileSync(file,'old\n')
    cli(['add','file'])
    cli(['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','base'])
    writeFileSync(file,'new\n')
    utimesSync(file,1700000000,1700000000)
    const oid=cli(['hash-object','file'])
    const loose=hash=>join(dir,'.git/objects',hash.slice(0,2),hash.slice(2))
    assert(!existsSync(loose(oid)))
    for(const mode of ['workdir','tree-workdir']) for(const reverse of [0,1]) {
      const {json}=await run('diff',['mode='+mode,'from=HEAD','reverse='+reverse,'patch=1'])
      const diff=JSON.parse(json)
      assert.equal(diff.files.length,1)
      assert.match(diff.patch,reverse?/^\+old$/m:/^\+new$/m)
    }
    writeFileSync(file,Buffer.alloc((8<<20)+1))
    await assert.rejects(run('diff',['mode=workdir','reverse=1']),{code:'limit'})
    writeFileSync(file,'different size')
    unlinkSync(loose(cli(['rev-parse','HEAD:file'])))
    for(const reverse of [0,1])
      await assert.rejects(run('diff',['mode=workdir','reverse='+reverse]),{code:'limit'})
  })

  await t.test('cat bounds intermediate trees even for a tiny leaf', async () => {
    const cli = (args,input) => execFileSync('git',args,{cwd,input,
      env:{PATH:process.env.PATH,HOME:cwd,GIT_CONFIG_NOSYSTEM:'1'}}).toString().trim()
    const blob=cli(['hash-object','-w','--stdin'],'tiny')
    const tree=rows=>cli(['mktree'],rows)
    const parent=(name,oid)=>tree('040000 tree '+oid+'\t'+name+'\n')
    const leaf='100644 blob '+blob+'\tleaf\n'
    const nested=oid=>parent('a',parent('b',oid))+':a/b/leaf'
    const cat=spec=>git.run('cat',['spec='+spec],{cwd})
    assert.equal((await cat(nested(tree(leaf)))).data.toString(),'tiny')
    const rows=Array.from({length:34000},(_,i)=>'100644 blob '+blob+'\t'+String(i).padStart(230,'0')+'\n')
    const big=tree(rows.join('')+leaf)
    assert(Number(cli(['cat-file','-s',big]))>8<<20)
    await assert.rejects(cat(nested(big)),{code:'limit'})
  })

  await t.test('cat and escaped diff output enforce 8 MiB', async () => {
    const file = join(cwd, 'sub/ok')
    writeFileSync(file, Buffer.alloc((8 << 20) + 1))
    const [oid] = JSON.parse((await git.run('hash-object', ['write=1', 'path='+file], { cwd })).json)
    await assert.rejects(git.run('cat', ['spec='+oid], { cwd }), { code:'limit' })
    writeFileSync(file, '"'.repeat(5 << 20) + '\n')
    await assert.rejects(git.run('diff', ['patch=1', 'text=1'], { cwd }), { code:'limit' })
  })

  await t.test('ancestor cat, rename detection, symbolic refs and exact worktree removal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plb-revisions-'))
    t.after(()=>rmSync(dir,{recursive:true,force:true}))
    const run = (name,args) => git.run(name,args,{cwd:dir})
    const cli = (args,input) => execFileSync('git',args,{cwd:dir,input,
      env:{PATH:process.env.PATH,HOME:dir,GIT_CONFIG_NOSYSTEM:'1'}})
    await run('init',['path='+dir,'branch=main'])
    const body='x'.repeat((8<<20)+1)
    const header='committer Test <test@example.org> 1700000000 +0000\ndata 1\nx\n'
    cli(['fast-import','--quiet'],'blob\nmark :1\ndata '+body.length+'\n'+body+'\n'+
      'commit refs/heads/main\n'+header+'M 100644 :1 bigfile\n\n'+
      'commit refs/heads/main\n'+header+'D bigfile\n\n')
    for(const spec of ['HEAD~1:bigfile','HEAD^:bigfile','HEAD~1^{tree}:bigfile'])
      await assert.rejects(run('cat',['spec='+spec]),{code:'limit'})
    await assert.rejects(run('diff',['mode=tree','from=HEAD~1','to=HEAD','renames=1']),{code:'limit'})
    cli(['symbolic-ref','refs/tags/alias','refs/heads/main'])
    await run('tag',['action=delete','name=alias'])
    const parent=join(dir,'siblings'), wt=join(parent,'nested')
    cli(['worktree','add','-q','-b','nested',wt,'HEAD'])
    await assert.rejects(run('worktree',['action=remove','path='+parent+'/','force=1']),{code:'notworktree'})
    assert(existsSync(join(wt,'.git')))
    writeFileSync(join(wt,'dirty'),'x')
    await assert.rejects(run('worktree',['action=remove','path='+wt+'/']),{code:'dirty'})
    await run('worktree',['action=remove','path='+wt+'//','force=1'])
    assert(!existsSync(wt))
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

test('C10 native preflight, output limits, cancellation and symbolic target guards',()=>{
  const read=name=>readFileSync(new URL('../../native/git/'+name,import.meta.url),'utf8')
  const addon=read('addon.c'), refs=read('ops_refs.c'), repo=read('ops_repo.c')
  const remote=read('ops_remote.c'), history=read('ops_history.c')
  assert.match(addon,/j->out.limit = OUTPUT_LIMIT;\s+j->op = string_value/)
  assert.match(remote,/push_ctx ctx = .*OUTPUT_LIMIT.*OUTPUT_LIMIT/)
  assert.match(refs,/notes->conflicts.limit = OUTPUT_LIMIT/)
  assert.match(refs,/notes->conflicts.n--;\s+notes->conflicts.p\[notes->conflicts.n\] = '\\0'/)
  assert.match(remote,/else checkout_options\(&opts.checkout_opts/)
  assert.match(addon,/cb->sideband_progress = sideband_progress/)
  assert.match(addon,/oid && git_reference_lookup[^\n]*&& git_reference_target\(upstream\)/)
  assert.match(refs,/if \(!tip\).*goto done/)
  assert.match(refs,/if \(oid && git_object_lookup/)
  assert.match(refs,/wn != n \|\| memcmp\(wpath, path, n\)/)
  assert.match(refs,/dirty = 1;\s+if \(git_repository_open_from_worktree.+&& git_status_list_new/)
  assert.match(refs,/if \(!writing\).*goto done;[\s\S]*fopen\(path.p, "a"\)/)
  assert.doesNotMatch(repo.slice(repo.indexOf('static int cat_id'),repo.indexOf('static int op_ls_tree')), /git_revparse_single/)
  assert.match(history,/dopts.max_size = OUTPUT_LIMIT/)
  assert.match(history,/if \(!diff_within_limit\(repo, diff, workdir_side\)\)[\s\S]*git_diff_find_similar/)
  assert.match(history,/rc == GIT_ENOTFOUND && k == workdir_side/)
  assert.match(remote,/git_clone\([^;]+;\s+if \(code < 0\) \{\s+rc = is_cancelled\(j\) \? fail\(j, "cancelled", "operation cancelled"\)/)
  assert.doesNotMatch(repo,/git_tree_entry_bypath/)
  assert.match(repo,/git_tree_entry_byname[\s\S]*odb_within_limit\(odb, id, NULL, NULL\);\s+if \(rc < 0\) break;[\s\S]*git_tree_lookup/)
})
