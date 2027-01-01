<template>
<main v-if="s&&ready" class="studio">
 <div class="between studio-head">
    <div class="row fill"><h1 :title="s.title">{{s.title}}</h1><small>{{s.allowCloud?'Remote enabled':'Local only'}}</small></div>
    <div class="actions">
        <RouterLink class="btn" :to="'/compare/'+s.id"><IconColumns2/>Compare</RouterLink>
        <Button v-if="s.access==='owner'" @click="guide"><IconBook/>Make guide</Button>
        <Button v-if="s.access==='owner'" @click="share=true"><IconShare/>Share</Button>
        <Button v-if="editable" class="primary" @click="models=true"><IconSparkles/>Annotate</Button>
    </div>
 </div>
 <div v-if="job" class="run between">
    <RouterLink :to="'/jobs/'+job.id">{{job.state}} · {{job.scanned}} of {{job.total}} blocks · {{job.written}} explanations</RouterLink>
    <span>{{job.preview.at(-1)?.text||job.log.at(-1)}}</span>
 </div>
 <div v-if="recovered" class="run between"><span>A private draft from {{clock(recovered.start)}} is available.</span><button @click="recover">Compare draft</button><button @click="forget">Discard draft</button></div>
 <div class="tabs mobile">
    <button v-for="name in ['Steps','Replay','Review']" :key="name" :class="{active:mobile===name}" @click="mobile=name">{{name}}</button>
 </div>
 <div class="work" :class="{vertical}">
    <aside class="left scroll" :class="{hidden:mobile!=='Steps'}">
        <div class="tabs"><button v-for="name of ['Steps','Outline','Graphs','Queue']" :key="name" :class="{active:left===name}" @click="left=name">{{name==='Outline'?'Tree':name}}</button></div>
        <Graphs v-if="left==='Graphs'" :session="s" @select="selectNote" @seek="selectStep"/>
        <template v-else-if="left==='Queue'">
            <ReviewGame v-if="editable" :session="s" :at="at" :a="a" :b="b" :reload="reload" @select="selectNote"/>
            <ReviewQueue :session="s" @select="selectNote" @action="revise"/>
        </template>
        <template v-else>
            <details v-if="job?.preview.length" open><summary>AI, running · {{job.preview.length}}</summary>
                <button v-for="n in job.preview" :key="n.id" class="line" @click="showPreview(n)"><time>{{clock(n.start)}}</time>{{n.text}}</button>
            </details>
            <input v-model="query" placeholder="Find in recording" aria-label="Find in recording">
            <template v-if="left==='Steps'">
                <button v-for="row in filtered" :key="row.id" class="line" :class="{current:step?.id===row.id,bad:failed(row)}" @click="selectStep(row)">
                    <time>{{clock(row.start)}}</time><span>{{row.command||row.path||'Terminal output'}}</span>
                </button>
                <small v-if="!filtered.length">No matching steps.</small>
            </template>
            <template v-else>
                <label>Detail
                    <select v-model.number="depth"><option :value="-1">All levels</option><option v-for="d in depths" :key="d" :value="d">{{d===0?'Top level':'Through level '+d}}</option></select>
                </label>
                <button v-for="n of outline" :key="n.id" class="line" :class="{current:note?.id===n.id}" :style="{paddingLeft:8+Math.min(n.depth,6)*12+'px'}" title="Show last item · Right-click for start" @click="visit(n,true)" @contextmenu.prevent="visit(n,false)">
                    <time>{{clock(n.start)}}</time><span>{{n.text}}<small :class="{bad:n.kind==='mistake'||n.result==='failure'}" style="display:block">{{n.tool}} · {{n.kind}} · {{n.result}}</small></span>
                </button>
                <small v-if="!outline.length">Select a range and press C to add an annotation.</small>
            </template>
            <button v-if="editable" class="link" @click="create('goal')">+ Add goal</button>
        </template>
    </aside>
    <Evidence v-model:mode="evidence" :s="s" :at="at" :a="a" :b="b" :step="step" v-model:focus="focus" :class="{hidden:mobile!=='Replay'}" @step="selectStep" @reload="reload()" @quote="terminal_quote"/>
    <aside class="right scroll" :class="{hidden:mobile!=='Review'}">
        <div class="tabs"><button v-for="name in ['Review','Interview','History','Details']" :key="name" :class="{active:right===name}" @click="right=name">{{name}}</button></div>
        <template v-if="right==='Review'">
            <div class="between">
                <Button v-if="editable" class="link" label="+ Note" @click="create('step')"/>
                <div class="actions"><Button aria-label="Undo" :disabled="!undo.length" @click="revert(false)"><IconArrowBackUp/></Button><Button aria-label="Redo" :disabled="!redo.length" @click="revert(true)"><IconArrowForwardUp/></Button></div>
            </div>
            <section v-if="preview" class="sheet stack">
                <small>AI, running · {{preview.tool||preview.model}}</small>
                <p>{{preview.text}}</p>
                <details v-if="thinking"><summary>Model reasoning</summary><p class="wrap">{{thinking}}</p></details>
                <RouterLink :to="'/jobs/'+job?.id">Inference inspector</RouterLink>
                <button @click="previewIndex=-1">Close</button>
            </section>
            <NoteEditor v-else-if="note" :key="note.id+':'+editKey" ref="editor" :note="note" :session="s" :at="at" :a="a" :b="b" :read-only="!editable" @action="revise" @closed="note=undefined" @reload="reload(true)" @saved="saved" @remove="remove"/>
            <template v-else>
                <h3>{{step?.command||'Select a moment'}}</h3>
                <small>From {{clock(a,true)}} to {{clock(b,true)}}</small>
                <p v-if="step" :class="failed(step)?'bad':'muted'">{{step.exit===null?'Exit status not recorded':'Exit status '+step.exit}}</p>
                <p v-if="!nearby.length" class="muted">No explanation yet. Mark the beginning and end with A and B. Press C to explain what happened.</p>
            </template>
            <template v-if="nearby.length">
                <h3>At this moment</h3>
                <button v-for="n in nearby" :key="n.id" class="snippet" @click="selectNote(n)"><small>{{n.author}} · {{n.status}}</small>{{n.text}}</button>
            </template>
            <RouterLink :to="{path:'/search',query:{session:s.id,q:step?.command||''}}">Ask about this session</RouterLink>
        </template>
        <Interview v-if="right==='Interview'" :session="s" @seek="seek" :at="at" @reload="reload()" @sync="sync_playback"/>
        <SessionDetails v-if="right==='Details'" :s="s" @reload="reload()"/>
        <template v-if="right==='History'">
            <small v-if="!s.history.length">No edits yet</small>
            <div v-for="(r,i) in [...s.history].reverse()" :key="i" class="stack tight">
                <small>{{r.at.slice(0,19).replace('T',' ')}} UTC</small>
                <strong>{{r.who}} · {{r.operation}}</strong>
                <del v-if="r.before">{{r.before.text}}</del><p>{{r.after?.text}}</p>
                <button v-if="r.after" class="link" @click="seek(r.after.start)">View moment</button>
                <button v-if="editable&&r.before&&r.before.text!=='[PRIVATE]'" class="link" @click="revise({action:'restore',index:s.history.length-i-1})">Restore earlier note for review</button>
                <hr>
            </div>
        </template>
    </aside>
 </div>
 <Timeline :preview="job?.preview" @preview="showPreview" :session="s" :at="at" :a="a" :b="b" :selected="note?.id||''" :playing="playing" v-model:speed="speed" v-model:zoom="zoom" v-model:skip="skip" v-model:loop="loop" @toggle="toggle" @seek="seek" @layer="layer" @select="selectNote" @edit="move" @mark="mark" @range="range" @create="create('step')"/>
 <footer class="between"><div class="row"><small>{{s.steps.length}} steps · {{s.notes.length}} annotations</small><span class="muted small">{{s.access}}</span></div>
   <div class="actions"><button class="quiet" @click="vertical=!vertical">{{vertical?'Columns':'Stack panes'}}</button><button class="quiet" @click="help=true">Shortcuts</button></div>
 </footer>
 <ModelDialog v-model="models" :session="s" :fresh="!!route.query.new" @started="started"/>
 <Sharing v-model="share" :session="s" :at="at" :a="a" :b="b"/>
 <Dialog v-model:visible="help" modal header="Keyboard shortcuts" :draggable="false"><KeyBindings v-model="custom"/></Dialog>
 <Dialog v-model:visible="trackDialog" modal header="Timeline" :draggable="false">
    <form class="stack" @submit.prevent="saveTrack"><label>Name<input v-model="track.name" required></label><label>Color<input v-model="track.color" type="color"></label><label>Position<input type="number" min="1" :max="s.layers.length+1" v-model.number="track.position"></label><Button type="submit" class="primary" label="Save timeline"/></form>
 </Dialog>
</main>
<p v-else class="center">Opening recording…</p>
</template>
<script setup lang="ts">
import {ref,computed,onMounted,onBeforeUnmount,reactive,nextTick} from 'vue'
import {useRoute,useRouter} from 'vue-router'
import {IconBook,IconColumns2,IconSparkles,IconShare,IconArrowBackUp,IconArrowForwardUp} from '@tabler/icons-vue'
import Dialog from 'primevue/dialog'
import Button from 'primevue/button'
import NoteEditor from '../components/NoteEditor.vue'
import Evidence from '../components/Evidence.vue'
import SessionDetails from '../components/SessionDetails.vue'
import Graphs from '../components/Graphs.vue'
import ReviewGame from '../components/ReviewGame.vue'
import ReviewQueue from '../components/ReviewQueue.vue'
import {bindings,defaults,ids,seek_frame} from '../services/shortcuts'
import {useWorkspace} from '../stores/workspace'
import KeyBindings from '../components/KeyBindings.vue'
import Timeline from '../components/Timeline.vue'
import ModelDialog from '../components/ModelDialog.vue'
import Sharing from '../components/Sharing.vue'
import Interview from '../components/Interview.vue'
import {useSession} from '../stores/editor'
import {clock,type Step,type Note} from '../../../shared-types/records'
import type {TimelineAction} from '../../../shared-types/changes'
import {api} from '../services/api'
import {notify} from '../services/status'
const route=useRoute(),router=useRouter()
const {s,at,a,b,evidence,left,right,vertical,mobile,focus,speed,skip,loop,playing,zoom,step,job,note,nearby,editable,activeLayer,recovered,undo,redo,seek,toggle,mark,range,select,open,reload,started,rememberPosition,stop,forget,persist,revert,remove,editKey}=useSession(String(route.params.id))
const models=ref(false),share=ref(false),help=ref(false)
const custom=ref(defaults()),ws=useWorkspace()
const query=ref(''),editor=ref<InstanceType<typeof NoteEditor>>()
const trackDialog=ref(false),track=reactive({id:'',name:'',position:1,color:'#83c8ff'})
const failed=(row:Step)=>row.exit===null?/error|failed|invalid/i.test(row.output):row.exit!==0
const matches=(v:string)=>v.toLowerCase().includes(query.value.toLowerCase())
const filtered=computed(()=>s.value?.steps.filter(row=>matches(row.command+' '+row.output))??[])
const depth=ref(-1),depths=computed(()=>Array.from(new Set(s.value?.notes.map(n=>n.depth))).sort((a,b)=>a-b))
const outline=computed(()=>s.value?.notes.filter(n=>(depth.value<0||n.depth<=depth.value)&&matches(n.text)).sort((x,y)=>x.start-y.start)??[])
const previewIndex=ref(-1)
const preview=computed(()=>job.value?.preview[previewIndex.value])
const thinking=computed(()=>job.value?.traces.find(t=>t.stage==='annotate'&&t.index===previewIndex.value)?.reasoning)
function showPreview(item:Note){
 previewIndex.value=job.value?.preview.indexOf(item)??-1
 if(playing.value)toggle()
 seek(item.start);right.value='Review';mobile.value='Review'
}
function selectStep(row:Step){previewIndex.value=-1;select(row);right.value='Review';mobile.value='Replay'}
function lastItem(item:Note){
 const frames=s.value!.recording.frames
 let low=0,high=frames.length
 while(low<high){
    const mid=(low+high)>>>1
    if(frames[mid][0]<=item.end)low=mid+1
    else high=mid
 }
 return low&&frames[low-1][0]>=item.start?frames[low-1][0]:item.end
}
function visit(item:Note,end:boolean){
 selectNote(item)
 if(end)seek(lastItem(item))
}
function selectNote(item:Note){previewIndex.value=-1;select(item);right.value='Review';mobile.value='Review'}
function create(kind:string){
 previewIndex.value=-1
 if(!editable.value||!s.value)return
 right.value='Review';mobile.value='Review';editKey.value++
 const evidence=s.value.steps.filter(t=>t.start===a.value||t.end>a.value&&t.start<b.value).slice(0,2000).map(t=>t.id)
 note.value={id:'',start:a.value,end:b.value,text:kind==='secret'?'[PRIVATE]':'',kind,layer:activeLayer.value,result:'unknown',status:'pending',origin:'human',author:'',editor:'',depth:0,tool:'',parent:'',reason:'',effect:'',fix:'',evidence}
}
/** A compound operation is committed atomically. History remains the source for older edits. */
async function revise(input:TimelineAction):Promise<void>{
 if(!s.value||!editable.value)return
 if(input.action==='restore'&&!confirm('Restore the earlier wording and mark it for review?'))return
 const result=await api.revise(s.value,input)
 undo.value=[];redo.value=[]
 await reload(true)
 const changed=s.value.notes.find(n=>n.id===result.selected)
 if(changed)selectNote(changed)
 if(input.action==='challenge')right.value='Interview'
}
async function recover(){
 if(!recovered.value||!editable.value)return
 const d=recovered.value
 await reload()
 if(!editable.value)return
 const current=s.value?.notes.find(n=>n.id===d.id)
 if(current)selectNote(current)
 else{range(d.start,d.end);create('step')}
 await nextTick()
 editor.value?.restore(d)
 recovered.value=undefined
}
function layer(id?:string){
 if(id)activeLayer.value=id
 if(!s.value||!editable.value)return
 const idx=s.value.layers.findIndex(l=>l.id===id)
 Object.assign(track,{id:id??'',name:'',color:'#83c8ff',position:(idx<0?s.value.layers.length:idx)+1},s.value.layers[idx]??{})
 trackDialog.value=true
}
async function saveTrack(){
 const v=await api.layer(s.value!,{id:track.id||undefined,name:track.name,color:track.color,position:track.position-1})
 activeLayer.value=v.id;trackDialog.value=false;await reload()
}
async function guide(){const g=await api.draft(s.value!.id);await router.push('/guides/'+g.id)}
async function saved(value:Note,before?:Note){await persist(value,before)}
async function move(n:Note){const before=s.value?.notes.find(v=>v.id===n.id);await saved(await api.note(s.value!,n),before)}
/** Co-review changes playback without moving the editor selection or saving a draft. */
function sync_playback(t:number,play:boolean):void{
    seek(t)
    if(playing.value!==play)toggle()
}
function terminal_quote(text:string):void{
    if(step.value)range(step.value.start,step.value.end)
    create('step')
    if(note.value)note.value.text=text
}
/** Desktop shortcuts never intercept typing, native controls or dialog navigation. */
function keys(e:KeyboardEvent):void{
 if(!s.value||e.altKey||e.isComposing||document.querySelector('[role=dialog][aria-modal=true]:not([aria-hidden=true])')||(e.target as Element)?.closest('input,textarea,select,[contenteditable=true]'))return
 const k=e.key.toLowerCase()
 if(e.ctrlKey||e.metaKey){
    if(k==='arrowleft'||k==='arrowright'){e.preventDefault();seek(at.value+(k==='arrowright'?5:-5))}
    if(k==='z'&&editable.value){e.preventDefault();void revert(e.shiftKey).catch(notify)}
    return
 }
 if(k==='?'&&!Object.values(custom.value).includes(k)){
    e.preventDefault();help.value=true;return
 }
 if(left.value==='Outline'&&((k==='arrowup'&&custom.value.previous===k)||(k==='arrowdown'&&custom.value.next===k))){
    e.preventDefault()
    const edges=outline.value.flatMap(n=>[n.start,n.end]).sort((a,b)=>a-b)
    const target=k==='arrowup'?edges.findLast(t=>t<at.value):edges.find(t=>t>at.value)
    if(target!==undefined){if(playing.value)toggle();seek(target)}
    return
 }
 if((k===','||k==='.')&&!Object.values(custom.value).includes(k)){
    e.preventDefault()
    if(playing.value)toggle()
    seek(seek_frame(s.value.recording.frames,at.value,k==='.'))
    return
 }
 if(e.shiftKey&&(k==='a'||k==='e')&&editable.value){
    e.preventDefault();mark(k==='a'?'a':'b');return
 }
 if(!e.shiftKey&&note.value&&((k==='a'&&custom.value.start==='a')||(k==='e'&&!Object.values(custom.value).includes(k)))){
    e.preventDefault();seek(k==='a'?note.value.start:lastItem(note.value));return
 }
 if(k===' '&&(e.target as Element)?.closest('button,a'))return
 const name=ids.find(id=>custom.value[id]===k)??(k==='+'&&custom.value.expand==='='?'expand':undefined)
 if(!name)return
 if(e.repeat&&['remove','create','play','save','protect','pin'].includes(name))return
 e.preventDefault()
 switch(name){
    case 'play':toggle();break
    case 'start':mark('a');break
    case 'end':mark('b');break
    case 'create':create('step');break
    case 'protect':create('secret');break
    case 'pin':range(at.value,at.value);create('discovery');break
    case 'save':void editor.value?.commit().catch(notify);break
    case 'close':note.value=undefined;break
    case 'remove':if(note.value?.id&&editable.value)void remove(note.value).catch(notify);break
    case 'focus':focus.value=!focus.value;break
    case 'cycle':loop.value=!loop.value;break
    case 'begin':seek(0);break
    case 'finish':seek(s.value.duration);break
    case 'expand':zoom.value=Math.min(400,zoom.value*2);break
    case 'shrink':zoom.value=Math.max(1,zoom.value/2);break
    case 'forward':case 'back':
        if(playing.value)toggle()
        seek(seek_frame(s.value.recording.frames,at.value,name==='forward'))
        break
    case 'next':case 'previous':{
        const rows=s.value.steps,next=rows[rows.indexOf(step.value!)+(name==='previous'?-1:1)]
        if(next)selectStep(next)
        break
    }
 }
}
const ready=ref(false)
let disposed=false
onMounted(async()=>{
 custom.value=await bindings(ws.user!.id).catch(()=>defaults())
 await open(Number(route.query.at))
 if(disposed)return
 ready.value=true
 const match=s.value?.notes.find(n=>n.id===route.query.note)
 if(match)selectNote(match)
 if(route.query.new&&editable.value)models.value=true
 window.addEventListener('keydown',keys)
})
onBeforeUnmount(()=>{disposed=true;window.removeEventListener('keydown',keys);stop();void rememberPosition().catch(notify)})
</script>
<style scoped>
.studio{height:calc(100dvh - 65px);display:flex;flex-direction:column}
.studio-head{padding:13px 22px;border-bottom:1px solid var(--line)}
.studio-head h1{font-size:1.35rem;max-width:39vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.work{display:grid;grid-template-columns:clamp(265px,21vw,370px) minmax(0,1fr) clamp(340px,28vw,460px);min-height:300px;flex:1}
.work.vertical{display:flex;overflow:auto;flex-direction:column}.vertical>*{flex:none;min-height:35vh}
aside{padding:0 16px 16px;background:var(--panel);overflow-wrap:anywhere}
aside>.tabs{gap:9px;padding-top:9px;margin-bottom:16px;position:sticky;top:0;background:var(--panel);z-index:2}
aside>.tabs button{font-size:.875rem}
.left input{width:100%;margin-bottom:14px}
.line,.snippet{width:100%;justify-content:start;padding:12px 9px;border:none;border-left:3px solid transparent;border-radius:4px;line-height:1.55;font-weight:500;overflow-wrap:anywhere}
.line time{flex:none;white-space:nowrap;font-size:.8rem;color:var(--muted)}
.line.current{background:var(--select);border-left-color:var(--action)}
.line.current.bad{background:#98485736;border-color:var(--fail)}
.snippet{display:grid;background:var(--bar)}
footer{padding:2px 18px;background:var(--bar)}footer button{font-size:.83rem}
.run{padding:6px 20px;font-size:.9rem;background:var(--raised)}.run span{max-width:54vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mobile{display:none}
@media(max-width:1110px){
 .work{display:block;min-height:460px;overflow:auto}.work>*{height:100%}.mobile{display:flex;justify-content:center}.hidden{display:none}.studio{height:auto}.studio-head h1{max-width:88vw}.studio-head .fill{flex-basis:100%}
}
</style>
