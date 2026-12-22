const source=name=>require('node:fs').readFileSync('Device/'+name,'utf8')
class Element {
 constructor(tag='div'){
  this.tag=tag;this.children=[];this.dataset={};this.attributes={};this.style={};this.listeners={}
  this.disabled=false
  this.classList={toggle(){},add(){},contains:cls=>this.className?.split(' ').includes(cls)}
 }
 set textContent(s){this.valueText=s;this.children=[]}
 get textContent(){return (this.valueText??'')+this.children.map(n=>n.textContent).join('')}
 get lastChild(){return this.children.at(-1)}
 setAttribute(k,v){this.attributes[k]=String(v)}
 addEventListener(name,fn){this.listeners[name]=fn}
 append(...items){for(const item of items){this.children.push(item);item.parent=this}}
 replaceChildren(...items){this.children=[];this.valueText='';this.append(...items)}
 replaceWith(next){this.parent.children.splice(this.parent.children.indexOf(this),1,next);next.parent=this.parent}
 remove(){this.parent.children.splice(this.parent.children.indexOf(this),1)}
 showModal(){this.open=true}
 close(){this.open=false;this.onclose?.()}
 querySelector(q){return this.querySelectorAll(q)[0]??null}
 querySelectorAll(q){
  const simple=(n,s)=>s===':scope'?n===this:s[0]==='#'?n.id===s.slice(1):
   s[0]==='.'?n.classList.contains(s.slice(1)):s==='[data-tab]'?n.dataset.tab!=null:n.tag===s
  const selectors=q.split(',').map(s=>{
   const [,parent,relation,child]=s.trim().match(/^(?:(\S+?)\s*(>|\s)\s*)?([^\s>]+)$/)
   const exclude=[...child.matchAll(/:not\(([^)]+)\)/g)].map(m=>m[1])
   const tag=child.split(':not(')[0]
   return n=>{
    if(!simple(n,tag)||exclude.some(x=>simple(n,x)))return false
    if(!parent)return true
    for(let p=n.parent;p;p=p.parent){
     if(simple(p,parent))return true
     if(relation==='>')break
    }
    return false
   }
  })
  return this.all().slice(1).filter(n=>selectors.some(matches=>matches(n)))
 }
 all(){return [this,...this.children.flatMap(child=>child.all())]}
 byId(id){return this.all().find(n=>n.id===id)}
 byClass(cls){return this.all().filter(n=>n.className?.split(' ').includes(cls))}
}
// Build the real template hierarchy so ancestor selectors also see dynamic cards.
const template=source('studio.template.html'),htmlTree=require('@lezer/html').parser.parse(template)
function templateElement(node,map){
 const tag=node.firstChild,read=n=>template.slice(n.from,n.to)
 const el=new Element(read(tag.getChild('TagName')))
 for(const attr of tag.getChildren('Attribute')){
  const key=read(attr.firstChild),value=attr.getChild('AttributeValue')
  el.setAttribute(key,value?read(value).slice(1,-1):'')
 }
 const {id,hidden,'class':cls,'data-tab':tab}=el.attributes
 if(id){el.id=id;map.set(id,el)}
 if(tab)el.dataset.tab=tab
 el.hidden=hidden!=null;el.className=cls||''
 for(let c=tag.nextSibling;c;c=c.nextSibling){
  if(c.name==='Element')el.append(templateElement(c,map))
  if(c.name==='Text'&&read(c).trim())el.append(Object.assign(new Element('text'),{textContent:read(c)}))
 }
 return el
}
module.exports={Element,templateElement,htmlTree}
