import {build} from 'esbuild'
import {readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
import * as icons from 'lucide'
const dir='../dist/device'
mkdirSync(dir,{recursive:true})
const worker=await build({entryPoints:['shell.js'],bundle:true,format:'iife',platform:'browser',target:'safari17',minify:true,metafile:true,alias:{'node:zlib':'./zlib.js'},write:false})
const result=await build({entryPoints:[process.argv.includes('--ios')?'ios-studio.js':'studio.js'],bundle:true,platform:'browser',target:'safari17',minify:true,metafile:true,alias:{'@zcode/contracts':resolve('../legacy/Engine/contracts.js')},outfile:dir+'/workspace.js',define:{REACT_RUNTIME:JSON.stringify(process.argv.includes('--ios')?readFileSync('templates/react.min.js','utf8'):''),SHELL_CODE:JSON.stringify(worker.outputFiles[0].text),SAMPLE:JSON.stringify(readFileSync('../App/Orbit.html','utf8'))}})
function svg([tag,attrs,children=[]]){
 return '<'+tag+' '+Object.entries(attrs).filter(([k])=>k!=='key').map(([k,v])=>k+'="'+v+'"').join(' ')+'>'+children.map(svg).join('')+'</'+tag+'>'
}
const source=readFileSync('studio.template.html','utf8').replace('/*SKIN*/',()=>readFileSync('skin.css','utf8')).replace(/\{\{(\w+)\}\}/g,(_,name)=>svg(icons[name]))
const js=readFileSync(dir+'/workspace.js','utf8').replace(/<\/script/gi,'<\\/script')
writeFileSync(dir+'/studio.html',source.replace('/*BUNDLE*/',()=>js))
let notices=''
for(const name of new Set(Object.keys({...result.metafile.inputs,...worker.metafile.inputs}).map(s=>s.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1]).filter(Boolean).concat('lucide'))){
 const prefix='../node_modules/'+name+'/'
 const file=['license','LICENSE','LICENSE.md','LICENSE.txt','LICENSE-MIT','LICENSE-MIT.txt','LICENSE-MIT.md'].find(k=>existsSync(prefix+k))
 if(name==='clean-git-ref'){notices+='clean-git-ref · Eli White · Apache 2.0 (see LICENSE)\n';continue}
 if(name==='diff3'){for(const src of ['diff3.js','onp.js'])notices+=name+'\n'+readFileSync(prefix+src,'utf8').split('\n').slice(0,22).join('\n')+'\n';continue}
 if(!file)throw Error('License missing '+name)
 notices+=name+'\n'+readFileSync(prefix+file,'utf8')+'\n\n'
}
writeFileSync(dir+'/Components.txt',notices)
