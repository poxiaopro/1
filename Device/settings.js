export function settings({el,native,begin,setProfile,toast}){
const ios=!!window.PocketLabNative
let profiles=[],editing=null
// Keep committed settings separate from the editable fields, including iOS AutoFill changes.
let profile=null
function endpoint(value){
 let raw=value.trim().replace(/^(https?)：\/\//i,'$1://')
 if(!raw)throw Error('请填写服务商的接口地址。')
 if(/[\s\\\u200b-\u200f\u2060\ufeff]/u.test(raw))throw Error('地址中含有空格或隐藏字符，请重新粘贴。')
 if(/^https?:\/\//i.test(raw)===false){
  if(raw.includes('://')||raw.startsWith('/')||/^https?:/i.test(raw))throw Error('请填写 HTTP 或 HTTPS 地址，包含正确的协议和端口。')
  raw='https://'+raw
 }
 let u
 try{u=new URL(raw)}catch{throw Error('无法识别地址，请检查域名和端口。')}
 if(!['http:','https:'].includes(u.protocol))throw Error('仅支持 HTTP 或 HTTPS。')
 if(u.username||u.password||raw.split('://')[1].split(/[/?#]/)[0].includes('@'))throw Error('地址中不能包含账号或密码。')
 if(raw.includes('#'))throw Error('请使用接口地址，去掉 # 及后面的内容。')
 if(!u.hostname||u.hostname.startsWith('.')||u.hostname.includes('..'))throw Error('域名格式不正确。')
 for(const k of u.searchParams.keys()){
   if(/^(api[-_]?key|access[-_]?token|token|key|authorization)$/i.test(k))throw Error('请从地址中移除密钥，单独填入 API Key。')
 }
 const base=u.pathname.replace(/\/+$/,'')
 if(!base)u.pathname='/v1/chat/completions'
 else if(/\/v\d+(?:beta\d*)?$/i.test(base))u.pathname=base+'/chat/completions'
 else if(/\/chat\/completions$/i.test(base))u.pathname=base
 else if(/\/(responses|messages|models)$/i.test(base))throw Error('当前版本使用 Chat Completions，请填写兼容的接口地址。')
 // Preserve arbitrary provider-specific full paths and version parameters.
 return u.href
}
function targetName(url){
 const u=new URL(url)
 return u.origin+u.pathname+(u.search?'（含查询参数）':'')
}
function warn(field,text){
 el('error').textContent=text
 el(field).setAttribute('aria-invalid','true')
 el(field).focus()
 el(field).scrollIntoView({block:'nearest'})
}
function clearErrors(){
 el('error').textContent=''
 for(const f of ['address','model','key'])el(f).removeAttribute('aria-invalid')
}
function updateTarget(){
 clearErrors()
 el('plainWarning').hidden=true
 try{
  const url=endpoint(el('address').value)
  el('target').textContent='请求地址　'+targetName(url)
  el('plainWarning').hidden=!url.startsWith('http://')
 }
 catch{el('target').textContent='默认使用 HTTPS。HTTP 网关请写明 http:// 和端口。'}
}
function editSettings(resume=false,selected=profile){
 editing=selected
 const profile=editing
 el('nickname').value=profile?.name||'' 
 el('address').value=profile?.address||''
 el('model').value=profile?.model||''
 el('key').value=''
 el('remember').checked=!!editing?.keep
 el('key').placeholder=profile?'已配置，留空沿用当前密钥':'粘贴服务商密钥'
 el('save').textContent=resume?'保存并继续':'保存设置'
 el('save').onclick=()=>commitSettings(resume)
 updateTarget()
 el('settings').showModal()
}
async function commitSettings(resume){
 clearErrors()
 let address
 try{address=endpoint(el('address').value)}catch(e){return warn('address',e.message)}
 const model=el('model').value.trim()
 if(!model)return warn('model','请填写服务商提供的模型 ID。')
 let key=el('key').value.trim()
 if(!key&&editing){
  if(new URL(address).origin!==new URL(editing.address).origin)return warn('key','服务商已更换，请为新地址输入密钥。')
  if(!ios)key=editing.key
 }
 if(!key&&!(ios&&editing))return warn('key','请填写 API Key。关闭应用后需要重新配置。')
 key=key.replace(/^Bearer\s+/i,'')
 if((!key&&!(ios&&editing))||/^Bearer$/i.test(key)||/[^\x21-\x7e]/.test(key)||key.length>4096)
  return warn('key','密钥格式不正确，请检查空格、隐藏字符或长度。')
 const keep=el('remember').checked
 if(ios){
  el('save').disabled=true
  try{
   await native('storeProfile',{action:'save',name:el('nickname').value.trim()||model,address,model,keep,
    ...(editing?{profileId:editing.profileId}:{}),...(key?{key}:{})})
   await load()
   el('key').value=''
   el('settings').close()
   toast(keep?'模型设置已存入本机钥匙串':'设置仅在本次打开期间有效')
   if(resume)begin(false)
  }catch{el('error').textContent='无法保存模型配置，请检查地址和密钥。'}
  finally{el('save').disabled=false}
  return
 }
 const next={address,model,key,keep,name:el('nickname').value.trim()||model,id:editing?.id||String(Date.now())}
 let note=keep?'模型设置已存入本机钥匙串':'设置仅在本次打开期间有效'
 el('save').disabled=true
 const replace=()=>editing?profiles.map(p=>p===editing?next:p):[...profiles,next]
 try{
  await change(replace(),next)
 }catch{
  if(profiles.some(p=>p.keep)){el('error').textContent='钥匙串更新失败，配置未更改。请检查签名权限。';return}
  next.keep=false;await change(replace(),next);note='钥匙串不可用，配置仅在本次有效'
 }finally{el('save').disabled=false}
 el('key').value=''
 el('settings').close()
 toast(note)
 if(resume)begin(false)
}
el('address').oninput=updateTarget
el('model').oninput=el('key').oninput=clearErrors
el('settings').onclose=()=>{el('key').value=''}
el('discard').onclick=()=>el('settings').close()


async function change(list,next){
 const stored=list.filter(p=>p.keep)
 if(stored.length||profiles.some(p=>p.keep)){
  const value=stored.length?JSON.stringify({list:stored,current:next?.keep?next.id:stored[0].id}):''
  await native('storeProfile',{value})
 }
 profiles=list;profile=next;setProfile(next)
}
async function load(){
 try{
  const saved=await native('loadProfile')
  if(!saved)return
  if(ios){
   profiles=saved.profiles
   profile=profiles.find(p=>p.profileId===saved.currentProfileId)||profiles[0]||null
   setProfile(profile)
   return
  }
  const v=JSON.parse(saved)
  const valid=p=>p.key&&p.model&&endpoint(p.address)===p.address
  profiles=(v.list||[{...v,id:'legacy',name:v.model}]).filter(valid).map(p=>({...p,keep:true}))
  profile=profiles.find(p=>p.id===v.current)||profiles[0]||null
  setProfile(profile)
 }catch{toast('请重新配置模型',true)}
}
if(ios){
 const update=async(action,p)=>{await native('storeProfile',{action,profileId:p.profileId});await load()}
 return {edit:editSettings,load,target:targetName,all:()=>profiles,choose:p=>update('select',p),remove:p=>update('delete',p)}
}
return {edit:editSettings,load,target:targetName,all:()=>profiles,choose:p=>change(profiles,p),remove:p=>{
 const rest=profiles.filter(a=>a!==p)
 return change(rest,p===profile?rest[0]||null:profile)
}}
}
