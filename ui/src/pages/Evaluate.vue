<template>
 <main class="page stack">
    <div class="between"><h1>Model comparisons</h1><RouterLink to="/jobs">Analysis jobs</RouterLink></div>
    <template v-if="!id">
        <section class="sheet stack">
            <h2>Compare two completed runs</h2>
            <p>Choose two timelines for the same recording. AutoDocs hides their names until you reveal the results. Editors of that recording can rate the same examples independently.</p>
            <label>Recording<select v-model="session" @change="left='';right=''">
                <option disabled value="">Choose a recording</option><option v-for="s of ws.items.filter(s=>s.access==='owner'&&!s.live)" :key="s.id" :value="s.id">{{s.title}}</option>
            </select></label>
            <p v-if="session&&runs.length<2">Start two analyses from the recording. Local rules can serve as one baseline.</p>
            <div class="grid">
                <label>First run<select v-model="left"><option v-for="job in runs" :key="job.id" :value="job.id">{{label(job)}}</option></select></label>
                <label>Second run<select v-model="right"><option v-for="job in runs" :key="job.id" :value="job.id">{{label(job)}}</option></select></label>
            </div>
            <Button class="primary" :disabled="!left||!right||left===right" label="Start blind review" @click="create"/>
        </section>
        <div v-for="item in items" :key="item.id" class="between sheet">
            <RouterLink :to="'/evaluate/'+item.id">{{item.title}}</RouterLink><small>{{item.created}}</small>
        </div>
        <Training/>
    </template>
    <template v-else-if="trial">
        <div class="between">
            <RouterLink to="/evaluate">All comparisons</RouterLink>
            <strong>{{trial.title}}</strong>
            <Button label="Copy link for editors" @click="copy"/>
        </div>
        <template v-if="trial.results">
            <h2>Run results</h2>
            <div class="grid">
                <article v-for="(run,index) of [trial.results.left,trial.results.right]" :key="index" class="sheet stack">
                    <h3>{{index?'B':'A'}} · {{run.boundary}} → {{run.model}}</h3>
                    <p>{{run.seconds.toFixed(1)}} seconds · {{run.tokens}} reported tokens · {{run.adjustments}} edits</p>
                    <p v-if="run.reference">{{run.missed}} missing starts from {{run.reference}} approved start times. {{run.extra}} additional start times.</p>
                    <p v-else>No approved reference boundaries.</p>
                    <p v-if="run.outcomes">{{run.wrong}} different outcomes among {{run.outcomes}} aligned reviewed examples.</p>
                    <small v-if="run.cost!==undefined">Estimated cost {{run.cost.toFixed(4)}}</small>
                </article>
            </div>
            <small v-if="trial.results.compared">Reviewers chose the same answer for {{trial.results.agree}} of {{trial.results.compared}} pairs of ratings on the same example.</small>
            <p v-else>There are no independently rated pairs yet.</p>
            <details><summary>All ratings and reasons</summary>
                <p v-for="(v,i) of trial.results.votes" :key="i">{{clock(v.at,true)}} · {{choice(v.winner)}} · {{v.seconds.toFixed(1)}} seconds · {{v.reason}}</p>
            </details>
        </template>
        <div class="between">
            <label><input type="checkbox" v-model="differences" @change="position=0">Only disagreements</label>
            <div class="actions">
                <Button label="Previous" :disabled="!position" @click="position--"/>
                <small>{{selected?position+1:0}} of {{cases.length}}</small>
                <Button label="Next" :disabled="position+1>=cases.length" @click="position++"/>
            </div>
        </div>
        <template v-if="selected">
            <RouterLink :to="'/sessions/'+trial.session+'?at='+selected.at">Watch evidence at {{clock(selected.at,true)}}</RouterLink>
            <pre class="sample">{{selected.example}}</pre>
            <div class="grid">
                <article class="sheet stack" v-for="(row,i) in [selected.left,selected.right]" :key="i">
                    <h2>{{i?'B':'A'}}</h2>
                    <template v-if="row">
                        <small>{{clock(row.start,true)}} – {{clock(row.end,true)}} · depth {{row.depth}} · {{row.kind}}</small>
                        <p>{{row.text}}</p><strong>{{row.result}}</strong>
                    </template>
                    <small v-else>No corresponding annotation.</small>
                </article>
            </div>
            <template v-if="!trial.results">
                <label>What differs?<textarea v-model="reason" placeholder="Boundary, missing step, diagnosis, wording or expected outcome"></textarea></label>
                <div class="actions">
                    <Button v-for="v in choices" :key="v" :class="{active:previous?.winner===v}" :label="choice(v)" @click="rate(v)"/>
                </div>
            </template>
        </template>
        <p v-else>No examples match this selection.</p>
        <Button v-if="!trial.results" label="Reveal run names and results" @click="reveal"/>
    </template>
 </main>
</template>
<script setup lang="ts">
// External
import {ref,onMounted,computed,watch} from 'vue'
import {useRoute,useRouter} from 'vue-router'
import Button from 'primevue/button'
// Ours
import {useWorkspace} from '../stores/workspace'
import {notify} from '../services/status'
import {api} from '../services/api'
import {clock} from '../../../shared-types/records'
import type {Job} from '../../../shared-types/models'
import type {Trial,Verdict} from '../../../shared-types/evaluation'
import Training from '../components/Training.vue'
const id=String(useRoute().params.id??''),router=useRouter(),ws=useWorkspace()
const left=ref(''),right=ref(''),session=ref(''),position=ref(0),differences=ref(false)
const trial=ref<Trial>(),items=ref<Awaited<ReturnType<typeof api.trials>>>([])
const runs=computed(()=>ws.jobs.filter(j=>j.session===session.value&&j.state==='complete'))
const cases=computed(()=>trial.value?.cases.filter(c=>!differences.value||c.difference)??[])
const selected=computed(()=>cases.value[position.value])
const previous=computed(()=>trial.value?.votes.find(v=>v.at===selected.value?.at))
const choices=['left','right','tie','neither'] as const
const reason=ref('')
let start=0
const label=(j:Job)=>j.created.slice(0,19).replace('T',' ')+' · '+(j.options.rules?'Rules':j.options.boundaryModel+' → '+j.options.annotateModel)
const choice=(v:Verdict['winner'])=>({left:'Prefer A',right:'Prefer B',tie:'Equivalent',neither:'Neither'})[v]
watch(selected,()=>{reason.value=previous.value?.reason??'';start=performance.now()})
/** The server chooses a random presentation order shared across reviewers. */
async function create():Promise<void>{const item=await api.compare(session.value,left.value,right.value);await router.push('/evaluate/'+item.id)}
/** Measure time from opening this case, not from opening the entire recording. */
async function rate(winner:Verdict['winner']):Promise<void>{
    if(!selected.value||!trial.value)return
    const vote={at:selected.value.at,winner,reason:reason.value,seconds:(performance.now()-start)/1000}
    await api.vote(id,vote)
    trial.value.votes=trial.value.votes.filter(v=>v.at!==vote.at).concat(vote)
    if(position.value+1<cases.value.length)position.value++
    notify('Rating saved')
}
async function copy():Promise<void>{await navigator.clipboard.writeText(location.href);notify('Restricted link copied')}
async function reveal():Promise<void>{trial.value=await api.trial(id,true)}
onMounted(async()=>{if(id)trial.value=await api.trial(id);else items.value=await api.trials()})
</script>
<style scoped>.sample{background:var(--term);color:#eaf4ff;padding:18px;border-radius:8px;max-height:300px;overflow:auto}select{width:100%}</style>
