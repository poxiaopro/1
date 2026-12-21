const blob=new Blob([SHELL_CODE],{type:'text/javascript'})
let url
export function execute(cmd,proj,cwd,signal){
 if(signal?.aborted)return Promise.reject(Error('已停止，文件保持不变。'))
 return new Promise((resolve,reject)=>{
  url??=URL.createObjectURL(blob)
  const worker=new Worker(url)
  function end(){
   clearTimeout(timer)
   signal?.removeEventListener('abort',abort)
   worker.onmessage=worker.onerror=worker.onmessageerror=null
   worker.terminate()
  }
  function fail(reason){end();reject(Error(reason))}
  function abort(){fail('已停止，文件保持不变。')}
  const timer=setTimeout(()=>fail('命令超过 12 秒，已停止。'),12000)
  signal?.addEventListener('abort',abort,{once:true})
  worker.onmessage=({data})=>{
   if(!data||typeof data!=='object')return fail('终端返回数据无效')
   if(data.error)return fail(data.error)
   if(!Number.isInteger(data.code)||!data.files||typeof data.files!=='object')return fail('终端返回数据无效')
   end();resolve(data)
  }
  worker.onmessageerror=()=>fail('无法读取终端消息')
  worker.onerror=e=>fail(e.message||'终端启动失败')
  try{worker.postMessage({cmd,files:proj.files,repo:proj.repo||{},cwd})}
  catch(e){fail(e?.message||'无法发送终端命令')}
 })
}
