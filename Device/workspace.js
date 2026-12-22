import {validPath} from './paths.js'

export function validate(files){
 if(!Object.hasOwn(files,'index.html'))throw Error('需要保留 index.html')
 const entries=Object.entries(files)
 if(entries.length>48)throw Error('每个项目最多 48 个文件。')
 let total=0
 for(const [path,text] of entries){
  validPath(path)
  const steps=path.split('/')
  steps.pop()
  while(steps.length){
   if(Object.hasOwn(files,steps.join('/')))throw Error('文件与文件夹重名：'+steps.join('/'))
   steps.pop()
  }
  if(typeof text!=='string'||text.length>180000)throw Error(path+' 文件内容无效或超过 18 万字符。')
  total+=text.length
 }
 if(total>450000)throw Error('项目超过 45 万字符。')
}
// Lengths, delimiters and lone surrogates are unambiguous in the JSON tuple encoding.
export function fingerprint(files){
 const bytes=new TextEncoder().encode(JSON.stringify(Object.keys(files).sort().map(path=>[path,files[path]])))
 let hash=0xcbf29ce484222325n
 for(const byte of bytes)hash=BigInt.asUintN(64,(hash^BigInt(byte))*0x100000001b3n)
 return hash.toString(16).padStart(16,'0')
}
const futureSchema='工作区版本过新，已以只读模式打开'
export function serializeWorkspace(db){
 if(db.schema>5)throw Error(futureSchema)
 const value=JSON.stringify(db)
 if(value.length>16000000)throw Error('工作区超过 16,000,000 字符，请删除旧快照或整理项目后重试。')
 return value
}
function validRelease(r){
 return r?.format==='html'&&Number.isSafeInteger(r.version)&&r.version>0&&Number.isFinite(r.at)&&
  typeof r.digest==='string'&&/^[a-f0-9]{16}$/.test(r.digest)
}
function freezeSnapshot(record){
 return Object.freeze({...record,files:Object.freeze({...record.files})})
}
function loadSnapshots(records){
 const snapshots=[],seen=new Set()
 const newest=Array.isArray(records)?records.filter(validRelease).sort((a,b)=>b.at-a.at):[]
 for(const s of newest){
  try{
   if(typeof s.label!=='string'||typeof s.id!=='string'||
     !/^snap-[a-f0-9]{32}$/.test(s.id)||seen.has(s.id))continue
   validate(s.files)
   if(fingerprint(s.files)!==s.digest)continue
   snapshots.push(freezeSnapshot(s))
   if(snapshots.length===5)break
   seen.add(s.id)
  }catch{/* Isolate corrupt historical data from the editable project. */}
 }
 return snapshots
}
export function normalizeWorkspace(raw,fallbackProject,lazy=false){
 const data=typeof raw==='string'&&raw?JSON.parse(raw):raw
 const readOnly=data?.schema>5
 const source=data?.projects??(!data&&fallbackProject?[fallbackProject]:null)
 if(!Array.isArray(source)||!source.length)throw Error('项目库读取失败，原数据未改动。')
 const projects=source.map(p=>{
  if(lazy&&p?.id!==data?.active&&!p?.files)return {...p,versions:p.versions??[],chat:p.chat??[],published:loadSnapshots(p.published)}
  if(!p?.files||!lazy&&typeof p.files['index.html']!=='string')throw Error('项目缺少入口，原数据未改动。')
  const project={...p,files:{...p.files},versions:p.versions??[],chat:p.chat??[],published:loadSnapshots(p.published)}
  if(!validRelease(p.release))delete project.release
  return project
 })
 const active=projects.find(p=>p.id===data?.active)?.id??projects[0].id
 return {db:{...data,schema:readOnly?data.schema:5,active,projects},readOnly,reason:readOnly?futureSchema:''}
}
// Call only after an HTML export succeeds, or as part of an atomic publication.
export function recordRelease(proj,format='html',at=Date.now()){
 if(format!=='html')return proj
 const digest=fingerprint(proj.files)
 const previous=validRelease(proj.release)?proj.release:null
 const version=(previous?.version??0)+(previous?.digest===digest?0:1)
 return {...proj,release:{version,at,format,digest}}
}
export function createPublishedSnapshot(proj,label,db={projects:[proj]}){
 if((proj.published?.length??0)>=5)throw Error('每个项目最多 5 个发布快照，请先删除旧快照。')
 if(typeof label!=='string'||!label.trim())throw Error('请输入发布名称。')
 validate(proj.files)
 const next=recordRelease(proj)
 const bytes=crypto.getRandomValues(new Uint8Array(16))
 const id='snap-'+Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')
 const snapshot=freezeSnapshot({id,label:label.trim(),...next.release,files:proj.files})
 next.published=[snapshot,...(proj.published??[])]
 const projects=db.projects.map(p=>p===proj||p.id===proj.id?next:p)
 if(!projects.includes(next))throw Error('工作区中找不到当前项目。')
 serializeWorkspace({...db,projects})
 return next
}
export function deletePublishedSnapshot(proj,id){
 return {...proj,published:(proj.published??[]).filter(s=>s.id!==id)}
}
