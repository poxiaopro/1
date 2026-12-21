import {basicSetup} from 'codemirror'
import {EditorView} from '@codemirror/view'
import {html} from '@codemirror/lang-html'
import {css} from '@codemirror/lang-css'
import {javascript} from '@codemirror/lang-javascript'
import {json} from '@codemirror/lang-json'
import {markdown} from '@codemirror/lang-markdown'
import {oneDark} from '@codemirror/theme-one-dark'
import {undo,redo} from '@codemirror/commands'
import {openSearchPanel} from '@codemirror/search'
export function editor(parent,path,doc,changed){
 const lang={html,css,js:javascript,md:markdown,json}[path.split('.').pop().toLowerCase()]
 const view=new EditorView({doc,parent,extensions:[basicSetup,document.documentElement.classList.contains("light")?[]:oneDark,EditorView.lineWrapping,EditorView.contentAttributes.of({autocorrect:'off',autocapitalize:'off',spellcheck:'false'}),lang?lang():[],EditorView.updateListener.of(u=>{if(u.docChanged)changed(u.state.doc.toString())})]})
 return {jump:n=>view.dispatch({selection:{anchor:view.state.doc.line(n).from},scrollIntoView:true}),undo:()=>undo(view),redo:()=>redo(view),search:()=>openSearchPanel(view),destroy:()=>view.destroy()}
}
