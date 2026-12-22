import {build} from 'esbuild'
import {readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import * as icons from 'lucide'

const base=import.meta.dirname
const read=name=>readFileSync(resolve(base,name),'utf8')
function svg([tag,attrs,children=[]]){
 return '<'+tag+' '+Object.entries(attrs).filter(([k])=>k!=='key').map(([k,v])=>k+'="'+v+'"').join(' ')+'>'+children.map(svg).join('')+'</'+tag+'>'
}

export async function buildStudioHtml({ios=false}={}){
 const common={absWorkingDir:base,bundle:true,format:'iife',platform:'browser',target:'safari17',minify:true,metafile:true,write:false}
 const worker=await build({...common,entryPoints:['shell.js'],alias:{'node:zlib':'./zlib.js'}})
 const result=await build({...common,entryPoints:[ios?'ios-studio.js':'studio.js'],
  alias:{'@zcode/contracts':resolve(base,'../legacy/Engine/contracts.js')},
  define:{REACT_RUNTIME:JSON.stringify(ios?read('templates/react.min.js'):''),SHELL_CODE:JSON.stringify(worker.outputFiles[0].text),SAMPLE:JSON.stringify(read('../App/Orbit.html'))}})
 const source=read('studio.template.html').replace('/*SKIN*/',()=>read('skin.css')).replace(/\{\{(\w+)\}\}/g,(_,name)=>svg(icons[name]))
 const js=result.outputFiles[0].text
 const html=source.replace('/*BUNDLE*/',()=>js.replace(/<\/script/gi,'<\\/script'))
 let notices=''
 for(const name of new Set(Object.keys({...result.metafile.inputs,...worker.metafile.inputs}).map(s=>s.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1]).filter(Boolean).concat('lucide'))){
  const prefix='../node_modules/'+name+'/'
  const file=['license','LICENSE','LICENSE.md','LICENSE.txt','LICENSE-MIT','LICENSE-MIT.txt','LICENSE-MIT.md'].find(k=>existsSync(resolve(base,prefix+k)))
  if(name==='clean-git-ref'){notices+='clean-git-ref · Eli White · Apache 2.0 (see LICENSE)\n';continue}
  if(name==='diff3'){for(const src of ['diff3.js','onp.js'])notices+=name+'\n'+read(prefix+src).split('\n').slice(0,22).join('\n')+'\n';continue}
  if(!file)throw Error('License missing '+name)
  notices+=name+'\n'+read(prefix+file)+'\n\n'
 }
 return {html,js,notices}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const dir=process.argv.find(arg=>arg.startsWith('--outdir='))?.slice(9)||resolve(base,'../dist/device')
 const {html,js,notices}=await buildStudioHtml({ios:process.argv.includes('--ios')})
 mkdirSync(dir,{recursive:true})
 writeFileSync(resolve(dir,'workspace.js'),js)
 writeFileSync(resolve(dir,'studio.html'),html)
 writeFileSync(resolve(dir,'Components.txt'),notices)
}
