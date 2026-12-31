<template>
<main class="page stack">
 <template v-if="!id">
    <div class="between"><h1>Guides</h1><RouterLink to="/">Choose a source recording</RouterLink></div>
    <div v-if="!list.length" class="center"><h2>Make a guide from your work</h2><p>Open a recording and choose Make guide. Keep the useful checks and move false starts into troubleshooting.</p></div>
    <div class="between sheet" v-for="g in list" :key="g.id"><div class="stack tight"><RouterLink :to="'/guides/'+g.id"><h3>{{g.title}}</h3></RouterLink><small>{{g.instructions.length}} instructions · {{g.published?'Edition '+g.published:'Draft'}} · {{g.at.slice(0,10)}}</small></div>
      <strong v-if="g.stale.length" class="action">{{g.stale.length}} need review</strong>
      <Button class="danger" label="Delete" @click="remove(g)"/>
    </div>
 </template>
 <template v-else-if="guide">
    <div class="between">
        <RouterLink to="/guides">All guides</RouterLink>
        <div class="actions">
            <select v-model.number="version" aria-label="Edition"><option :value="0">Working draft</option><option v-for="e of guide.editions" :key="e.revision" :value="e.revision">Edition {{e.revision}}</option></select>
            <a v-if="!dirty" class="btn" :href="'/api/guides/'+guide.id+'/markdown?revision='+version">Markdown</a>
            <a v-if="!dirty" class="btn" :href="'/api/guides/'+guide.id+'/offline?revision='+version">Offline lesson</a>
            <Button v-if="version" label="Create reader link" @click="invite(false)"/>
            <Button v-if="version" label="Revoke link" @click="invite(true)"/>
            <Button v-if="!version" label="Freeze edition" :disabled="guide.revision===guide.published||!!guide.stale.length||dirty" @click="publish"/>
        </div>
    </div>
    <div v-if="version&&link" class="sheet stack">
        <small>Anyone with this link can read edition {{version}} and send a report for 30 days. Recordings stay private.</small>
        <input readonly :value="link" aria-label="Reader link" @focus="($event.target as HTMLInputElement).select()">
    </div>
    <div class="tabs">
        <button v-for="name in modes" :key="name" :class="{active:mode===name}" :disabled="name==='Edit'&&!!version" @click="mode=name">{{name}}</button>
    </div>
    <p class="action" v-if="guide.stale.length">Changed sources · {{guide.stale.join(', ')}}</p>
    <p v-for="(warning,j) of guide.issues" :key="j" :class="warning.level==='blocked'?'danger':'muted'" v-show="!version&&mode==='Edit'">{{warning.instruction}} · {{warning.message}}</p>
    <div v-if="mode==='Edit'&&!version" class="stack">
        <details class="sheet">
            <summary>Parameters and excluded steps</summary>
            <div class="stack" @input="dirty=true">
                <small>Write {{example}} in the instructions, command, file edit or expected output. Values are examples until checked.</small>
                <div class="row" v-for="(p,j) in guide.parameters" :key="j">
                    <label>Name<input v-model="p.name" required></label>
                    <label>Example<input v-model="p.example" required></label>
                    <label>Type<select v-model="p.kind"><option>port</option><option>path</option><option>word</option></select></label>
                    <Button label="Remove" @click="guide.parameters?.splice(j,1);dirty=true"/>
                </div>
                <Button label="Add parameter" @click="parameter"/>
                <div class="stack" v-for="(o,j) in guide.omitted" :key="j">
                    <strong>{{o.title}}</strong><code>{{o.command}}</code>
                    <label>Why left out?<input v-model="o.reason"></label>
                </div>
            </div>
        </details>
        <label>Guide title<InputText v-model="guide.title" @input="dirty=true"/></label>
        <label>Audience and goal<textarea v-model="guide.description" @input="dirty=true"></textarea></label>
        <div v-for="(step,i) in guide.instructions" :key="i" class="sheet stack" @input="dirty=true" @change="dirty=true">
            <div class="between"><strong>{{i+1}}</strong><div class="actions">
                <Button label="Up" :disabled="!i" @click="move(i,-1)"/><Button label="Down" :disabled="i===guide.instructions.length-1" @click="move(i,1)"/>
                <Button label="Remove from guide" @click="exclude(i)"/>
            </div></div>
            <div class="grid"><label>Title<InputText v-model="step.title"/></label><label>Section<select v-model="step.branch"><option v-for="section in sections" :key="section">{{section}}</option></select></label></div>
            <div class="grid"><label v-for="field in fields" :key="field">{{field}}<textarea v-model="step[field]"></textarea></label></div>
            <div class="grid">
                <label>Check for this text in a reader’s result<InputText v-model="step.check"/></label>
                <label>Hints, one per line<textarea :value="step.hints?.join('\n')" @input="step.hints=($event.target as HTMLTextAreaElement).value.split('\n')"></textarea></label>
            </div>
            <label v-if="i">Depends on
                <select multiple v-model="step.requires"><option v-for="p in guide.instructions.slice(0,i)" :key="p.id" :value="p.id">{{p.title}}</option></select>
            </label>
            <div v-for="source in step.sources" :key="source.session+source.start" class="row">
                <RouterLink :to="href(source)">Evidence at {{clock(source.start)}}</RouterLink>
                <Button v-if="guide.stale.includes(step.title)" label="Confirm source now" @click="confirmSource(source)"/>
            </div>
        </div>
        <div class="actions sticky"><Button label="Add recommendation" @click="add"/><Button class="primary" :disabled="!dirty" label="Save draft" @click="save"/></div>
    </div>
    <div v-else-if="mode==='History'" class="stack">
        <EditionHistory :guide="guide"/>
        <h2>Repetitions</h2>
        <article class="sheet stack" v-for="candidate of guide.candidates" :key="candidate.command">
            <h3>Possible missing prerequisite</h3>
            <pre>{{candidate.command}}</pre>
            <p>{{candidate.pass}} of {{candidate.successes}} successful repeats and {{candidate.fail}} of {{candidate.failures}} failed repeats included this command before the first error. Test it separately before adding it.</p>
            <Button v-if="!version" label="Propose prerequisite" @click="propose(candidate.command)"/>
        </article>
        <p v-if="!guide.attempts.length">No independent attempts have been reported.</p>
        <div v-for="a of guide.attempts" :key="a.at" class="sheet stack tight"><strong>{{a.verdict}} · {{a.environment}}</strong><small>Revision {{a.revision}} · Step {{a.step+1}} · {{a.who}} · {{a.at.slice(0,10)}}</small><p>{{a.note}}</p><p v-if="a.divergence!==undefined">First different result at step {{a.divergence+1}}</p>
            <RouterLink v-if="a.recording" :to="'/sessions/'+a.recording">Open repeat</RouterLink>
            <Button v-if="!version&&a.note&&guide.instructions[a.step]" label="Propose troubleshooting note" @click="patch(a.step,a.note)"/>
        </div>
    </div>
    <div v-else-if="edition" class="split">
        <Walkthrough :edition="edition" :selected="selected" :practice="mode==='Practice'" :key="version+'-'+mode" v-model:checked="completed" @select="selected=$event"/>
        <aside class="stack sheet">
            <h2>Where this step came from</h2>
            <template v-if="current">
                <strong>{{current.title}}</strong>
                <p v-if="!current.sources.length">Author recommendation. No recorded evidence.</p>
                <RouterLink v-for="c in current.sources" :key="c.session+c.start" :to="href(c)">Watch {{clock(c.start)}} – {{clock(c.end)}} · Revision {{c.revision}}</RouterLink>
            </template>
            <hr>
            <h3>Record your attempt</h3>
            <small>{{completed.length}} checked · Step {{selected+1}} selected</small>
            <label>Compare with my recording
                <select v-model="recording">
                    <option value="">No attached recording</option>
                    <option v-for="s of ws.items.filter(s=>s.access==='owner'&&!s.live)" :key="s.id" :value="s.id">{{s.title}}</option>
                </select>
            </label>
            <label>Environment<InputText v-model="environment"/></label>
            <label>Outcome<select v-model="verdict"><option>unknown</option><option>pass</option><option>fail</option></select></label>
            <label>What differed?<textarea v-model="note"></textarea></label>
            <Button :disabled="!environment||dirty" label="Save attempt" @click="attempt"/>
        </aside>
    </div>
 </template>
</main>
</template>
<script setup lang="ts">
import {computed,onMounted,ref,watch,nextTick} from 'vue'
import {useRoute,onBeforeRouteLeave} from 'vue-router'
import Button from 'primevue/button'
import InputText from 'primevue/inputtext'
import {clock,type Guide,type Citation} from '../../../shared-types/records'
import {api} from '../services/api'
import {notify} from '../services/status'
import Walkthrough from '../components/Walkthrough.vue'
import EditionHistory from '../components/EditionHistory.vue'
import {useWorkspace} from '../stores/workspace'
const ws=useWorkspace(),recording=ref(''),link=ref(''),example='{{port}}'
const id=String(useRoute().params.id||''),guide=ref<Guide>(),list=ref<Guide[]>([]),modes=['Follow','Edit','Practice','History']
const fields=['command','detail','reason','expected'] as const,sections=['step','repair','prerequisite','alternative','background']
const target=Number(useRoute().query.instruction)
const selected=ref(Number.isInteger(target)&&target>=0?target:0),mode=ref('Follow'),version=ref(0),dirty=ref(false),completed=ref<number[]>([])
const verdict=ref('unknown'),note=ref(''),environment=ref('')
const edition=computed(()=>version.value?guide.value?.editions.find(e=>e.revision===version.value):guide.value)
const current=computed(()=>edition.value?.instructions[selected.value])
const href=(c:Citation)=>'/sessions/'+c.session+'?at='+c.start+(c.note?'&note='+c.note:'')
async function load(){
    if(!id){list.value=await api.guides();return}
    guide.value=await api.guide(id)
    if(!current.value)selected.value=0
    await nextTick()
    if(Number.isFinite(target))document.getElementById('instruction-'+selected.value)?.scrollIntoView()
}
async function remove(g:Guide){if(confirm('Delete this guide and its editions?')){await api.deleteGuide(g);await load()}}
async function publish(){guide.value=await api.publish(guide.value!);notify('Edition saved')}
async function save(){guide.value=await api.editGuide(guide.value!);dirty.value=false;notify('Draft saved')}
async function confirmSource(c:Citation){const s=await api.open(c.session);c.revision=s.revision;dirty.value=true}
async function attempt(){guide.value=await api.attempt(guide.value!,{revision:edition.value!.revision,environment:environment.value,note:note.value,recording:recording.value||undefined,verdict:verdict.value,step:selected.value});note.value='';notify('Attempt recorded')}
function move(index:number,offset:number){const rows=guide.value!.instructions;rows.splice(index+offset,0,rows.splice(index,1)[0]);dirty.value=true}
function add(){guide.value!.instructions.push({id:crypto.randomUUID(),requires:[],title:'',command:'',detail:'',reason:'',expected:'',branch:'step',sources:[]});dirty.value=true}
/** Create a link scoped to one saved release, with independent revocation. */
async function invite(revoke:boolean):Promise<void>{
 if(!revoke&&!confirm('Share this edition’s text with anyone holding the new link? Review commands, examples and output for private information.'))return
 link.value=(await api.readerLink(guide.value!,version.value,revoke)).url
 if(revoke)notify('Reader link revoked')
}
/** Add named fields only when the author chooses how to generalize an example. */
function parameter():void{
 const g=guide.value!
 g.parameters??=[]
 g.parameters.push({name:'',kind:'word',example:'',tested:[]});dirty.value=true
}
/** Keep a disposition for removed evidence rather than losing it. */
function exclude(i:number):void{
 const g=guide.value!,row=g.instructions.splice(i,1)[0]
 g.omitted??=[]
 g.omitted.push({title:row.title,command:row.command,sources:row.sources,reason:'Omitted by author'})
 dirty.value=true
}
/** Proposals change only the unsaved draft. */
function propose(command:string):void{
 guide.value!.instructions.unshift({id:crypto.randomUUID(),title:'Check this prerequisite',command,detail:'',reason:'',expected:'',branch:'prerequisite',sources:[]})
 dirty.value=true;mode.value='Edit'
}
/** A reported difference remains an explicitly labelled reader observation. */
function patch(index:number,text:string):void{
 const g=guide.value!
 g.instructions.splice(index+1,0,{id:crypto.randomUUID(),title:'Reported difference',command:'',detail:text,reason:'Reader observation, awaiting verification',expected:'',branch:'repair',sources:[]})
 dirty.value=true;mode.value='Edit'
}
onBeforeRouteLeave(()=>!dirty.value||confirm('Leave without saving this draft?'))
const progress_id=computed(()=>edition.value?'guide-steps.'+ws.user!.id+'.'+id+'.'+edition.value.revision:'')
watch(version,()=>{mode.value='Follow';selected.value=0;link.value=''})
watch(progress_id,key=>{
    if(!key)return
    const saved=JSON.parse(localStorage.getItem(key)??'[]')
    completed.value=Array.isArray(saved)?saved.filter(v=>Number.isSafeInteger(v)&&v>=0&&v<edition.value!.instructions.length):[]
})
watch(completed,checks=>{if(progress_id.value)localStorage.setItem(progress_id.value,JSON.stringify(checks))},{deep:true})
onMounted(load)
</script>
<style scoped>
.instruction{padding:20px;border-top:1px solid var(--line);border-left:3px solid transparent}
.selected{border-left-color:var(--action);background:var(--panel)}.command{padding:14px;background:var(--term);color:#eaf4ff;border-radius:6px}
aside,.sticky{position:sticky;top:15px;align-self:start}.sticky{bottom:0;background:var(--bg);padding:10px}
</style>
