import {basicSetup} from 'codemirror'
import {StateEffect,StateField,EditorState} from '@codemirror/state'
import {EditorView,Decoration} from '@codemirror/view'
import {html} from '@codemirror/lang-html'
import {css} from '@codemirror/lang-css'
import {javascript} from '@codemirror/lang-javascript'
import {json} from '@codemirror/lang-json'
import {markdown} from '@codemirror/lang-markdown'
import {oneDark} from '@codemirror/theme-one-dark'
import {undo,redo,cursorCharLeft,cursorCharRight} from '@codemirror/commands'
import {openSearchPanel} from '@codemirror/search'
const markLine=StateEffect.define()
const jumpLine=StateField.define({
 create:()=>Decoration.none,
 update(value,tr){
  for(const effect of tr.effects)if(effect.is(markLine)){
   if(!effect.value)return Decoration.none
   const line=tr.state.doc.line(effect.value)
   return Decoration.set([Decoration.line({class:'cm-jump-line',attributes:{'data-line':String(line.number)}}).range(line.from)])
  }
  return tr.docChanged?Decoration.none:value
 },
 provide:field=>EditorView.decorations.from(field)
})
export function editor(parent,path,doc,changed,readOnly=false){
 const lang={html,css,js:javascript,mjs:javascript,cjs:javascript,ts:()=>javascript({typescript:true}),tsx:()=>javascript({typescript:true,jsx:true}),jsx:()=>javascript({jsx:true}),md:markdown,json}[path.split('.').pop().toLowerCase()]
 const view=new EditorView({doc,parent,extensions:[basicSetup,jumpLine,EditorState.readOnly.of(readOnly),EditorView.editable.of(!readOnly),document.documentElement.classList.contains("light")?[]:oneDark,EditorView.lineWrapping,EditorView.contentAttributes.of({autocorrect:'off',autocapitalize:'off',spellcheck:'false'}),lang?lang():[],EditorView.updateListener.of(u=>{if(u.docChanged)changed(u.state.doc.toString())})]})
 let timer
 function jump(n){
  const line=Math.min(view.state.doc.lines,Math.max(1,Math.trunc(n)||1))
  const from=view.state.doc.line(line).from
  view.dispatch({selection:{anchor:from},effects:[markLine.of(line),EditorView.scrollIntoView(from,{y:'center'})]})
  clearTimeout(timer)
  timer=setTimeout(()=>view.dispatch({effects:markLine.of(0)}),1200)
 }
 function key(value){
  if(readOnly)return
  if(value==='←')cursorCharLeft(view)
  else if(value==='→')cursorCharRight(view)
  else view.dispatch({...view.state.replaceSelection(value==='Tab'?'\t':value),scrollIntoView:true,userEvent:'input.type'})
  view.focus()
 }
 return {jump,key,undo:()=>undo(view),redo:()=>redo(view),search:()=>openSearchPanel(view),
  destroy(){clearTimeout(timer);view.destroy()}}
}
