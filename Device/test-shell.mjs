import {execFileSync} from 'node:child_process'
import {writeFileSync,mkdirSync,rmSync,mkdtempSync} from 'node:fs'
import {build} from 'esbuild'
await build({alias:{'node:zlib':'./zlib.js'},entryPoints:['shell.js'],platform:'browser',bundle:true,format:'esm',outfile:'../dist/shell.mjs'})
const {execute}=await import('../dist/shell.mjs')
let ctx={files:{'index.html':'<html>hello</html>\n','src/hello.js':'console.log(1)\n'}}
for(const cmd of ['ls; cat index.html | wc -l','git init','git status','git add .','git status','git commit -m "first"','git status','echo "test" >> index.html','git status','git diff','git add index.html','git diff --cached','git commit -m "second"','git log --oneline']){
 ctx=await execute({...ctx,cmd})
 console.log(cmd,ctx.stdout,ctx.stderr)
 if(ctx.code)throw Error(cmd)
}
const d=mkdtempSync('../dist/verify-')
for(const [file,b] of Object.entries(ctx.repo)){
 const p=d+'/.git/'+file
 mkdirSync(p.slice(0,p.lastIndexOf('/')),{recursive:true})
 writeFileSync(p,Buffer.from(b,'base64'))
}
console.log(execFileSync('git',['fsck','--full'],{cwd:d}).toString())
console.log(execFileSync('git',['log','--oneline'],{cwd:d}).toString())
rmSync(d,{recursive:true})
