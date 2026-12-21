import {Bash,InMemoryFs} from 'just-bash/browser'
import {Buffer} from 'buffer'
import * as git from 'isomorphic-git'
import {createPatch} from 'diff'
import {validPath,validRepoPath} from './paths.js'
globalThis.Buffer=Buffer
// Map a fresh virtual working directory onto the Git filesystem API.
// The Git database lives separately from the shell filesystem and the model's file context.
const root='/work'
function adapter(disk){
 const wrap=fn=>async(...args)=>{
  try{return await fn(...args)}
  catch(e){const code=/^(E[A-Z]+):/.exec(e.message)?.[1];if(code)e.code=code;throw e}
 }
 const stat=wrap(async path=>{
  const s=await disk.stat(path)
  return {...s,dev:1,ino:1,uid:0,gid:0,ctime:s.mtime,ctimeMs:+s.mtime,mtimeMs:+s.mtime,mode:s.mode|(s.isDirectory?0o040000:0o100000),isFile:()=>s.isFile,isDirectory:()=>s.isDirectory,isSymbolicLink:()=>false}
 })
 return {promises:{stat,lstat:stat,
  readFile:wrap(async (p,opt)=>{
   if(!p)throw Error('missing path')
   const bytes=Buffer.from(await disk.readFileBuffer(p))
   const enc=typeof opt==='string'?opt:opt?.encoding
   return enc?bytes.toString(enc):bytes
  }),
  writeFile:wrap((p,b)=>disk.writeFile(p,b)),readdir:wrap(p=>disk.readdir(p)),
  mkdir:wrap((p,opt)=>disk.mkdir(p,opt)),rmdir:wrap(p=>disk.rm(p,{recursive:true})),
  unlink:wrap(p=>disk.rm(p)),readlink:wrap(p=>disk.readlink(p)),symlink:wrap(()=>{throw Error('不支持链接')})
 }}
}
const repoLimit=4000000
function safeCwd(path){
 return typeof path==='string'&&(path===root||path.startsWith(root+'/'))&&!path.includes('..')&&!/[\\\0]/.test(path)?path:root
}
const asTree=files=>Object.fromEntries(Object.entries(files).map(([k,v])=>[root+'/'+validPath(k),v]))
async function gitOp(files,repo,args){
 const disk=new InMemoryFs(asTree(files))
 let total=0
 for(const [k,v] of Object.entries(repo)){
  validRepoPath(k)
  if(typeof v!=='string'||v.length>4*Math.ceil((repoLimit-total)/3))throw Error('仓库过大或数据无效')
  const bytes=Buffer.from(v,'base64')
  total+=bytes.length
  if(total>repoLimit)throw Error('仓库过大')
  disk.writeFileSync(root+'/.git/'+k,bytes)
 }
 const opts={fs:adapter(disk),dir:root}
 const [cmd,...rest]=args
 if(!repo.HEAD&&cmd!=='init')throw Error('请先运行 git init')
 const matrix=()=>git.statusMatrix(opts)
 let out=''
 if(cmd==='init'){
  if(!repo.HEAD)await git.init({...opts,defaultBranch:'main'})
  out='本机 Git 仓库已就绪 · main'
 }else if(cmd==='status'){
  out=(await matrix()).map(([p,h,w,s])=>{
   if(h===w&&w===s)return ''
   const staged=s===h?' ':!s?'D':!h?'A':'M'
   return (!h&&!s?'??':staged+(s===w?' ':!w?'D':'M'))+' '+p
  }).filter(Boolean).join('\n')||'工作区干净'
 }else if(cmd==='add'){
  if(!rest.length)throw Error('用法：git add . 或 git add 文件名')
  const selected=(await matrix()).filter(([p])=>rest.some(x=>['.','-A','--all',p,'./'+p].includes(x)))
  if(!selected.length)throw Error('没有匹配文件')
  for(const [filepath,,w] of selected)await (w?git.add:git.remove)({...opts,filepath})
  out='已暂存 '+selected.length+' 个文件'
 }else if(cmd==='commit'){
  if(rest[0]!=='-m'||!rest[1]?.trim())throw Error('用法：git commit -m "说明"')
  if(!(await matrix()).some(([,h,,s])=>h!==s))throw Error('没有暂存的更改，请先 git add .')
  const oid=await git.commit({...opts,message:rest.slice(1).join(' '),author:{name:'PocketLab',email:'local@pocketlab.invalid'}})
  out='[main '+oid.slice(0,8)+'] '+rest.slice(1).join(' ')
 }else if(cmd==='log'){
  out=(await git.log({...opts,depth:50})).map(e=>e.oid.slice(0,8)+' '+e.commit.message.trim()).join('\n')
 }else if(cmd==='diff'){
  const staged=rest.includes('--cached')||rest.includes('--staged')
  let oid
  try{oid=await git.resolveRef({...opts,ref:'HEAD'})}catch{}
  const index=await git.walk({...opts,trees:[git.STAGE()],map:async(p,[a])=>a&&await a.type()==='blob'?[p,await a.oid()]:undefined})
  const map=new Map(index)
  for(const [filepath,h,w,s] of await matrix()){
   if(staged?h===s:(!s||s===w))continue
   const indexed=s?Buffer.from((await git.readBlob({...opts,oid:map.get(filepath)})).blob).toString():''
   const old=staged?(h?Buffer.from((await git.readBlob({...opts,oid,filepath})).blob).toString():''):indexed
   out+=createPatch(filepath,old,staged?indexed:files[filepath]||'')
  }
  out=out||'无差异'
 }else throw Error('本地支持 git init / status / add / commit -m / diff / log')
 const next=Object.create(null)
 total=0
 for(const p of disk.getAllPaths())if(p.startsWith(root+'/.git/')&&(await disk.stat(p)).isFile){
  const bytes=await disk.readFileBuffer(p)
  total+=bytes.length
  if(total>repoLimit)throw Error('仓库过大')
  next[validRepoPath(p.slice((root+'/.git/').length))]=Buffer.from(bytes).toString('base64')
 }
 return {repo:next,out}
}
async function snapshot(disk){
 const files={}
 for(const p of disk.getAllPaths()){
  if(!p.startsWith(root+'/')||p.includes('/.git/'))continue
  const st=await disk.lstat(p)
  if(st.isSymbolicLink)throw Error('项目不支持符号链接')
  if(st.isFile){
   const name=validPath(p.slice(root.length+1))
   files[name]=new TextDecoder('utf8',{fatal:true}).decode(await disk.readFileBuffer(p))
  }
 }
 return files
}
export async function execute({files,repo={},cmd,cwd=root}){
 cwd=safeCwd(cwd)
 const disk=new InMemoryFs(asTree(files),{maxTotalBytes:5000000})
 const shell=new Bash({fs:disk,cwd,env:{HOME:root},executionLimits:{maxLoopIterations:5000,maxCommandCount:1000,maxOutputSize:100000},
 customCommands:[{name:'git',execute:async args=>{
  try{
   const r=await gitOp(await snapshot(disk),repo,args)
   repo=r.repo
   return {stdout:r.out+'\n',stderr:'',exitCode:0}
  }catch(e){return {stderr:'git: '+e.message+'\n',stdout:'',exitCode:1}}
 }}]})
 const originalRepo=repo
 const r=await shell.exec(cmd)
 return {files:r.exitCode?files:await snapshot(disk),repo:r.exitCode?originalRepo:repo,cwd:safeCwd(r.env.PWD),stdout:r.stdout.slice(0,48000),stderr:r.stderr.slice(0,8000),code:r.exitCode}
}
if(typeof self!=='undefined')self.onmessage=async({data})=>{
 try{self.postMessage(await execute(data))}
 catch(e){self.postMessage({error:e.message||String(e)})}
}
