<template>
 <section class="pane scroll stack">
    <div class="between"><h2>Handover</h2><small>{{session.environment||'Environment not recorded'}}</small></div>
    <p>{{session.mission||session.title}}</p>
    <p v-if="session.plan">{{session.plan}}</p>
    <div class="sheet stack">
        <h3>Last check</h3>
        <button v-if="confirmed" class="link" @click="emit('step',confirmed)">{{clock(confirmed.start)}} · {{confirmed.command||confirmed.path||'Terminal output'}}</button>
        <pre v-if="confirmed">{{confirmed.output||'Exit status '+confirmed.exit}}</pre>
        <small v-else>No successful check identified. Verify the starting state before continuing.</small>
        <p v-for="n of handovers" :key="n.id">{{n.text}} <small>{{n.editor||n.author}} · {{n.status}}</small></p>
        <strong v-if="session.checks.length">Checks to run</strong>
        <code v-for="item in session.checks" :key="item">{{item}}</code>
        <details><summary>Failed attempts ({{failed.length}})</summary>
            <button v-for="t of failed" :key="t.id" class="link" @click="emit('step',t)">{{clock(t.start)}} · {{t.command||'Inspect diagnostic'}}</button>
        </details>
        <details><summary>Files touched ({{files.length}})</summary>
            <button v-for="t of files" :key="t.id" class="link" @click="emit('step',t)">{{clock(t.start)}} · {{t.path}}</button>
        </details>
        <details v-if="pending.length"><summary>Unanswered questions ({{pending.length}})</summary>
            <p v-for="q of pending" :key="q.id">{{clock(q.at)}} · {{q.text}}</p>
        </details>
    </div>
    <h3>Another terminal</h3>
    <label>Recording
        <select v-model="source" @change="open">
            <option value="">Choose a recording</option>
            <option v-for="v of candidates" :key="v.id" :value="v.id">{{session.related.includes(v.id)?'Linked · ':''}}{{v.title}}</option>
        </select>
    </label>
    <template v-if="other&&source===other.id&&candidates.some(c=>c.id===source)">
        <p v-if="mismatch" class="action">The environments differ. Check the paths, available tools and version assumptions before repeating the procedure.</p>
        <small>{{other.environment||'Second environment unknown'}}</small>
        <label>Second recording starts this many seconds after the first<input type="number" step="any" v-model.number="offset"></label>
        <div class="actions">
            <button v-if="hasClock" @click="sync">Use recorded start times</button>
            <button @click="offset=at">Start here</button>
            <button v-if="session.access==='owner'" @click="link(false)" class="primary">{{session.related.includes(source)?'Save timing':'Link recording'}}</button>
            <button v-if="session.access==='owner'&&session.related.includes(source)" @click="link(true)">Unlink</button>
        </div>
        <small>Each recording keeps its own sharing permissions.</small>
        <div class="between"><h3>{{session.title}}</h3><time>{{clock(at,true)}}</time></div>
        <Playback :frames="session.recording.frames" :width="session.recording.width" :height="session.recording.height" :theme="session.recording.theme" :at="at" :line-feed-returns="session.source==='Live recording'"/>
        <div class="between"><h3>{{other.title}}</h3><time>{{relative<0?'Not started':relative>other.duration?'Ended':clock(relative,true)}}</time></div>
        <Playback v-if="relative>=0" :frames="other.recording.frames" :width="other.recording.width" :height="other.recording.height" :theme="other.recording.theme" :at="relative" :line-feed-returns="other.source==='Live recording'"/>
        <RouterLink :to="'/compare/'+session.id+'/'+source">Align commands and compare outcomes</RouterLink>
    </template>
 </section>
</template>
<script setup lang="ts">
// External
import {computed,ref,onMounted,watch} from 'vue'
// Ours
import {clock,type Session,type Step} from '../../../shared-types/records'
import {useWorkspace} from '../stores/workspace'
import {api} from '../services/api'
import {notify} from '../services/status'
import Playback from './Playback.vue'
const props=defineProps<{session:Session;at:number}>()
const emit=defineEmits<{step:[step:Step];reload:[]}>()
const ws=useWorkspace(),source=ref(''),other=ref<Session>(),offset=ref(0)
const candidates=computed(()=>ws.items.filter(s=>s.id!==props.session.id&&!s.live))
const failed=computed(()=>props.session.steps.filter(t=>t.exit!==null&&t.exit!==0))
const confirmed=computed(()=>props.session.steps.findLast(t=>
    t.exit===0&&(/(^|\s)(?:test|check|verify|curl|pytest|nginx -t|ctest)(?:\s|$)/.test(t.command)||
    props.session.notes.some(n=>n.kind==='check'&&n.status==='accepted'&&n.result==='success'&&n.evidence.includes(t.id)))))
const files=computed(()=>Array.from(new Map(props.session.steps.filter(t=>t.path).map(t=>[t.path,t])).values()))
const handovers=computed(()=>props.session.notes.filter(n=>n.kind==='handover'&&n.status!=='rejected'))
const pending=computed(()=>props.session.questions.filter(q=>!q.answer))
const relative=computed(()=>props.at-offset.value)
const hasClock=computed(()=>Number.isFinite(props.session.recording.timestamp)&&Number.isFinite(other.value?.recording.timestamp))
const mismatch=computed(()=>props.session.environment&&other.value?.environment&&other.value.environment!==props.session.environment)
/** Use the two wall clocks only when both sources actually carry one. */
function sync():void{
    if(hasClock.value)offset.value=other.value!.recording.timestamp!-props.session.recording.timestamp!
}
/** A link never copies or grants the other recording. Refresh it when its revision changes. */
async function open():Promise<void>{
    other.value=undefined
    const id=source.value
    if(!id)return
    const value=await api.open(id)
    if(source.value!==id)return
    other.value=value
    offset.value=props.session.offsets?.[id]??0
    if(!props.session.related.includes(id))sync()
}
/** Store the relative start in seconds so pauses and zoom preserve both source clocks. */
async function link(remove:boolean):Promise<void>{
    const related=props.session.related.filter(v=>v!==source.value)
    if(!remove)related.push(source.value)
    await api.update(props.session,{related,offsets:{...props.session.offsets,[source.value]:offset.value}})
    emit('reload')
}
watch(()=>candidates.value.find(v=>v.id===source.value)?.revision,revision=>{
    if(!source.value||!other.value)return
    if(!revision){source.value='';other.value=undefined}
    else if(revision!==other.value.revision)void open().catch(notify)
})
onMounted(async()=>{source.value=props.session.related[0]??'';await open()})
</script>
<style scoped>
.pane{padding:18px;overflow-wrap:anywhere}.pane :deep(.terminal){min-height:290px;max-height:430px}.pane select{width:100%}details button{display:flex}
</style>
