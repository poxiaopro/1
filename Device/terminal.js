const blob=new Blob([SHELL_CODE],{type:'text/javascript'})
let url
export function execute(cmd,proj,cwd,signal){
 return new Promise((resolve,reject)=>{
  url??=URL.createObjectURL(blob)
  const worker=new Worker(url)
  function end(){clearTimeout(timer);worker.terminate();signal?.removeEventListener('abort',abort)}
  function fail(reason){end();reject(Error(reason))}
  function abort(){fail('已停止，文件保持不变。')}
  const timer=setTimeout(()=>fail('命令超过 12 秒，已停止。'),12000)
  signal?.addEventListener('abort',abort)
  worker.onmessage=({data})=>{end();data.error?reject(Error(data.error)):resolve(data)}
  worker.onerror=e=>fail(e.message||'终端启动失败')
  worker.postMessage({cmd,files:proj.files,repo:proj.repo||{},cwd})
 })
}
