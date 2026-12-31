<template>
<main class="page">
 <div class="between">
  <h1>{{review?'Review queue':'Library'}}</h1>
  <div class="actions">
    <Button v-if="!review" @click="example" :loading="loadingExample">Try an example</Button>
    <Button @click="record=true"><IconRecordMail/>Record</Button>
    <Button class="primary" @click="upload=true"><IconUpload/>Import</Button>
  </div>
 </div>
 <div v-if="resume&&!review" class="resume between">
   <div><small class="action">Continue where you left off</small><h2>{{resume.title}}</h2></div>
   <RouterLink class="btn" :to="'/sessions/'+resume.id">Resume <IconArrowRight/></RouterLink>
 </div>
 <div v-if="!ws.items.length" class="center">
    <IconTerminal2 size="52" class="tool"/>
    <h2>Start with a terminal recording</h2>
    <p>Import an existing file or record your next task. You can inspect every step before running a model.</p>
    <button class="link" @click="record=true">Show recording commands</button>
 </div>
 <template v-else>
    <div class="filters row">
        <InputText class="fill" v-model="query" placeholder="Filter by title, project or source" aria-label="Filter recordings"/>
        <select v-model="filter" aria-label="Visibility"><option value="">All recordings</option><option value="mine">Mine</option><option value="shared">Shared with me</option><option value="live">Live</option></select>
        <select v-model="sort" aria-label="Order"><option>Recent</option><option>Title</option><option>Duration</option></select>
    </div>
    <div v-if="review" class="tabs">
        <button v-for="v in ['Priority','Annotations','Questions','Privacy']" :key="v" :class="{active:queue===v}" @click="queue=v">{{v}}</button>
    </div>
    <details class="filters">
        <summary>Collections and saved filters</summary>
        <div class="row">
            <select v-model="label" aria-label="Collection"><option value="">All collections</option><option v-for="l of labels" :key="l">{{l}}</option></select>
            <label>Since<input v-model="since" type="date"></label>
            <label>License<input v-model="license" placeholder="All licenses"></label>
            <Button label="Save filter" @click="save_filter"/>
        </div>
        <div class="row" v-for="(v,i) of saved" :key="i">
            <Button :label="v.title" @click="restore(i)"/>
            <Button label="Forget" @click="saved.splice(i,1);store_filters()"/>
        </div>
    </details>
    <div class="list titles"><span>Recording</span><span>Duration</span><span>Review</span><span>Next action</span><span></span></div>
    <article v-for="s in rows" :key="s.id" class="list">
        <div class="stack tight">
            <RouterLink class="heading" :to="path(s)">{{s.title}}</RouterLink>
            <small>{{s.project||s.source}} · {{stamp(s.createdAt)}} · {{s.access==='owner'?'Mine':s.byName+' · '+s.access}}</small>
            <small v-if="review">{{s.privateCount||0}} privacy marks · {{s.unanswered||0}} unanswered questions</small>
        </div>
        <time>{{clock(s.duration)}}</time>
        <span v-if="s.live" class="good">Live</span>
        <span v-else-if="s.pending" class="action">{{s.pending}} pending</span>
        <span v-else>{{s.count?'Reviewed':'Unannotated'}}</span>
        <RouterLink :to="path(s)">{{s.live?'Watch':s.pending?'Review':s.count?'Open':'Annotate'}}</RouterLink>
        <Button v-if="s.access==='owner'" class="quiet" :aria-label="'Delete '+s.title" @click="inspect(s)"><IconTrash/></Button>
    </article>
    <p v-if="!rows.length" class="center">{{review?'No recordings awaiting review.':'No recordings match these filters.'}}</p>
 </template>
 <ImportDialog v-model="upload"/>
 <Dialog v-model:visible="record" modal header="Record a terminal" :draggable="false">
  <RecordInstructions :email="ws.user?.email??''"/>
 </Dialog>
 <Dialog :visible="!!remove" @update:visible="remove=undefined" header="Delete recording?" modal :draggable="false">
  <div class="stack"><strong>{{remove?.title}}</strong><p>The recording, notes, interview audio, jobs and sharing links will be removed. Existing guides may still contain excerpts.</p>
    <p v-if="impact">{{impact.notes}} notes · {{impact.audio}} audio tracks · {{impact.grants}} grants · {{impact.jobs}} analysis jobs</p>
    <p v-if="impact?.guides.length">Guides that will lose their source · {{impact.guides.join(', ')}}</p>
    <p>Downloads and already exported training data cannot be recalled.</p>
    <div class="actions"><Button label="Keep recording" @click="remove=undefined"/><Button class="danger" label="Delete permanently" @click="confirmDelete"/></div>
  </div>
 </Dialog>
</main>
</template>
<script setup lang="ts">
import {computed,ref,onMounted} from 'vue'
import {useRoute,useRouter} from 'vue-router'
import {examples} from '../services/transfer'
import type {Removal} from '../../../shared-types/imports'
import Button from 'primevue/button'
import Dialog from 'primevue/dialog'
import InputText from 'primevue/inputtext'
import {IconTrash,IconRecordMail,IconTerminal2,IconUpload,IconArrowRight} from '@tabler/icons-vue'
import {clock,type Summary} from '../../../shared-types/records'
import {api} from '../services/api'
import {useWorkspace} from '../stores/workspace'
import RecordInstructions from '../components/RecordInstructions.vue'
import ImportDialog from '../components/ImportDialog.vue'
import {lastSession} from '../services/drafts'
const ws=useWorkspace(),review=useRoute().path==='/reviews'
const upload=ref(false),record=ref(false),query=ref(''),filter=ref(''),sort=ref('Recent'),remove=ref<Summary>(),last=ref('')
const path=(s:Summary)=>(s.live?'/live/':'/sessions/')+s.id
const stamp=(at:string)=>at.slice(0,10)
const resume=computed(()=>ws.items.find(i=>i.id===last.value&&!i.live))
const router=useRouter(),loadingExample=ref(false),impact=ref<Removal>(),queue=ref('Priority')
const since=ref(''),license=ref(''),label=ref('')
const labels=computed(()=>[...new Set(ws.items.flatMap(s=>s.labels??[]))].sort())
interface Selection {title:string;q:string;since:string;license:string;label:string;filter:string}
const saved=ref<Selection[]>([])
const filterId='autodocs.filters.'+ws.user!.id
/** This list is account-scoped on this device. Never store session data with it. */
function store_filters():void{localStorage.setItem(filterId,JSON.stringify(saved.value))}
/** Save a reusable library query, independent of recording references. */
function save_filter():void{
    const title=prompt('Name this filter')?.trim()
    if(!title)return
    saved.value.push({title,q:query.value,since:since.value,license:license.value,label:label.value,filter:filter.value})
    store_filters()
}
/** Restoring a saved filter changes only this view. */
function restore(i:number):void{
    const v=saved.value[i]
    query.value=v.q;since.value=v.since;license.value=v.license;label.value=v.label;filter.value=v.filter
}
const priority=(s:Summary)=>(s.privateCount??0)*1000+s.pending*10+(s.unanswered??0)
const rows=computed(()=>ws.items.filter(s=>{
    if(review){
        if(!priority(s))return false
        if(queue.value==='Questions'&&!s.unanswered||queue.value==='Privacy'&&!s.privateCount||queue.value==='Annotations'&&!s.pending)return false
    }
    if(since.value&&s.createdAt<since.value||license.value&&!s.license.includes(license.value)||label.value&&!s.labels?.includes(label.value))return false
    if(filter.value==='mine'&&s.access!=='owner'||filter.value==='shared'&&s.access==='owner'||filter.value==='live'&&!s.live)return false
    return [s.title,s.source,s.project,s.goal,s.system,s.byName,...s.labels??[]].join(' ').toLowerCase().includes(query.value.toLowerCase())
}).sort((a,b)=>sort.value==='Title'?a.title.localeCompare(b.title):sort.value==='Duration'?b.duration-a.duration:review?priority(b)-priority(a):0))
/** Use the two labelled Fall fixtures. No production records are seeded on launch. */
async function example():Promise<void>{
    loadingExample.value=true
    try{
        const ids=await examples()
        await ws.refresh()
        await router.push('/sessions/'+ids[0]+'?at=34')
    }finally{loadingExample.value=false}
}
/** Show affected controlled copies before the owner confirms a deletion. */
async function inspect(s:Summary):Promise<void>{
    impact.value=await api.removal(s.id)
    remove.value=s
}
async function confirmDelete(){if(remove.value){await api.remove(remove.value.id);remove.value=undefined;await ws.refresh()}}
onMounted(async()=>{saved.value=JSON.parse(localStorage.getItem(filterId)??'[]');await ws.refresh();last.value=await lastSession(ws.user!.id)})
</script>
<style scoped>
.resume{background:var(--panel);border-left:4px solid var(--action);padding:20px 24px;margin-bottom:32px}
.resume h2{margin-top:5px}.filters{margin:24px 0}
.list{display:grid;grid-template-columns:minmax(0,1.8fr) 12% 16% 12% 40px;gap:14px;align-items:center;padding:18px 4px;border-bottom:1px solid var(--line)}
.list:hover:not(.titles){background:var(--panel)}
.titles{color:var(--muted);font-size:.875rem;padding:10px 4px}
.heading{color:var(--fg);font-weight:650;font-size:1.07rem}
@media(max-width:720px){.list{grid-template-columns:1fr auto}.titles{display:none}.filters input{flex-basis:100%}.list .stack{grid-column:1/-1}}
</style>
