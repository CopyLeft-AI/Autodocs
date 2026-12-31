<template>
<main class="page stack">
 <div class="between"><h1>Analysis jobs</h1><div class="actions"><RouterLink to="/evaluate">Compare and train</RouterLink><RouterLink to="/settings">Model settings</RouterLink></div></div>
 <div v-if="!id" class="stack">
    <div v-if="stats" class="sheet stack">
        <div class="grid">
            <div v-for="name in capacities" :key="name" class="stack tight">
                <strong>{{name==='recordings'?'Recordings':name==='local'?'Local requests':'Remote requests'}}</strong>
                <progress :value="stats[name].active" :max="stats[name].limit"></progress>
                <small>{{stats[name].active}} of {{stats[name].limit}} in use · {{stats[name].waiting}} waiting</small>
            </div>
        </div>
        <small>Server defaults · {{stats.boundaries}} → {{stats.descriptions}} · Transcription {{stats.whisper?'configured':'off'}} · Similarity search {{stats.embeddings?'configured':'off'}}</small>
    </div>
    <article v-for="row of ws.jobs" :key="row.id" class="between sheet">
        <div class="stack tight fill">
            <RouterLink :to="'/jobs/'+row.id"><h3>{{row.title}}</h3></RouterLink>
            <small>{{row.created.slice(0,19).replace('T',' ')}} UTC · {{row.options.rules?'Local rules':row.options.boundaryModel+' → '+row.options.annotateModel}}</small>
            <progress :value="row.scanned+row.written" :max="row.total+(row.total===row.scanned?row.events:row.total)"></progress>
            <small>{{row.scanned}} / {{row.total}} blocks checked · {{row.written}} explanations</small>
        </div>
        <span>{{row.state}}</span>
        <JobActions :job="row" @refresh="ws.refresh"/>
    </article>
    <div v-if="!ws.jobs.length" class="center"><h2>No analyses yet</h2><RouterLink to="/">Choose a recording and select Annotate</RouterLink></div>
 </div>
 <template v-else-if="job">
    <div class="sheet stack">
      <div class="between"><h2>{{job.title}}</h2><strong>{{job.state}}</strong><JobActions :job="job" @refresh="load"/></div>
      <div class="grid">
        <label>Event boundaries · {{job.scanned}} / {{job.total}}<progress :value="job.scanned" :max="job.total"></progress></label>
        <label>Explanations · {{job.written}} / {{job.scanned===job.total?job.events:'at least '+job.events}}<progress :value="job.written" :max="Math.max(1,job.events)"></progress></label>
      </div>
      <small>{{clock(job.elapsed)}} elapsed · {{job.eta===null?'Calculating remaining time':clock(job.eta)+' remaining (estimate)'}} · Service processor {{job.usage.cpu}}% · {{Math.round(job.usage.rss/1048576)}} MiB memory</small>
      <p v-if="job.error" class="bad">{{job.error}}</p>
      <p v-if="job.next">Retry scheduled for {{new Date(job.next).toISOString()}}</p>
      <RouterLink :to="'/sessions/'+job.session">Open session while analysis runs</RouterLink>
      <pre v-if="job.current">{{job.current}}</pre>
      <details><summary>Progress and retries</summary><pre>{{job.log.join('\n')}}</pre></details>
    </div>
    <h2>Inference inspector</h2>
    <div class="grid">
        <div class="sheet stack tight" v-for="row in totals" :key="row.stage">
            <strong>{{row.stage==='annotate'?'Descriptions':'Boundaries'}}</strong>
            <span>{{row.requests}} requests · {{row.seconds.toFixed(2)}} seconds in provider calls</span>
            <small>{{row.tokens}} tokens reported · {{row.errors}} request errors</small>
        </div>
    </div>
    <div class="between">
        <small>Source revision {{job.sourceRevision}} · {{job.protocol}} · Trace retention {{job.retention}}</small>
        <Button v-if="job.retention==='enabled'" label="Clear saved prompts and replies" @click="forget"/>
    </div>
    <small v-if="job.estimatedCost!==undefined">Estimated cost {{job.estimatedCost.toFixed(5)}} in the configured currency for calls reporting usage</small>
    <details><summary>Effective settings</summary><pre>{{JSON.stringify(job.config,null,2)}}</pre></details>
    <div class="grid">
        <label>Stage<select v-model="stage"><option value="boundaries">Model 0 · Event boundaries</option><option value="annotate">Model 1 · Descriptions</option></select></label>
        <label>Request<select v-model.number="index"><option v-for="(row,i) of traces" :key="i" :value="i">{{row.index+1}} · Attempt {{row.attempt}} · {{row.model}}</option></select></label>
    </div>
    <section v-if="trace" class="sheet stack">
        <div class="between"><strong>{{trace.model}}</strong><small>{{trace.elapsed}} ms · {{trace.finish||'Interrupted'}}</small></div>
        <div class="tabs"><button v-for="t in tabs" :key="t" :class="{active:tab===t}" @click="tab=t">{{t==='reasoning'?'Thinking':t==='prompt'?'Prompt':'Answer'}}</button></div>
        <p v-if="trace.error" class="bad">{{trace.error}}</p>
        <pre class="trace">{{trace[tab]||(!job.config.keepTraces?'Raw trace storage was disabled.':tab==='reasoning'?'Thinking was disabled or unavailable.':'Nothing recorded.')}}</pre>
        <div class="actions"><span v-for="(n,k) in trace.usage" :key="k">{{k}} · {{n}}</span></div>
        <details><summary>Request settings</summary><pre>{{JSON.stringify(trace.settings,null,2)}}</pre></details>
    </section>
    <p v-else>No model requests recorded for this stage.</p>
    <h3>Generated annotations</h3>
    <RouterLink v-for="n in job.preview" :key="n.id" :to="'/sessions/'+job.session+'?at='+n.start"><time>{{clock(n.start)}}</time> {{n.text}}</RouterLink>
 </template>
</main>
</template>
<script setup lang="ts">
import {ref,computed,onMounted,onUnmounted,watch} from 'vue'
import {useRoute} from 'vue-router'
import {useWorkspace} from '../stores/workspace'
import {api} from '../services/api'
import {clock} from '../../../shared-types/records'
import type {Stage} from '../../../shared-types/models'
import {notify} from '../services/status'
import JobActions from '../components/JobActions.vue'
import Button from 'primevue/button'
const stats=ref<Awaited<ReturnType<typeof api.diagnostics>>>()
const capacities=['recordings','local','remote'] as const
const route=useRoute(),id=String(route.params.id||''),ws=useWorkspace(),job=ref<Awaited<ReturnType<typeof api.job>>>()
const stage=ref<Stage>('annotate'),index=ref(0),tabs=['prompt','reasoning','answer'] as const,tab=ref<typeof tabs[number]>('answer')
const traces=computed(()=>job.value?.traces.filter(t=>t.stage===stage.value)??[]),trace=computed(()=>traces.value[index.value])
const totals=computed(()=>(['boundaries','annotate'] as const).map(stage=>{
    const group=job.value?.traces.filter(t=>t.stage===stage)??[]
    const seconds=group.reduce((sum,t)=>sum+t.elapsed/1000,0)
    const tokens=group.reduce((sum,t)=>sum+(t.usage.total_tokens??(t.usage.prompt_tokens??0)+(t.usage.completion_tokens??0)),0)
    return {stage,seconds,tokens,requests:group.length,errors:group.filter(t=>t.error).length}
}))
watch(stage,()=>index.value=0)
let timer=0,active=true
/** Keep token counts and timing when removing text traces. */
async function forget():Promise<void>{
    if(!job.value||!confirm('Remove saved prompts and replies from this job? Annotations and usage totals remain.'))return
    await api.control(job.value,'forget')
    await load()
}
async function load(){
 clearTimeout(timer)
 if(!id){
    await ws.refresh()
    stats.value=await api.diagnostics()
    if(active)timer=window.setTimeout(()=>void load().catch(notify),3000)
    return
 }
 const first=!job.value
 job.value=await api.job(id)
 if(first&&route.query.note){
    const pos=job.value.preview.findIndex(n=>n.id===route.query.note)
    index.value=Math.max(0,traces.value.findLastIndex(t=>t.index===pos))
 }
 if(active&&!['complete','failed','cancelled'].includes(job.value.state))timer=window.setTimeout(()=>void load().catch(notify),1000)
}
onMounted(load);onUnmounted(()=>{active=false;clearTimeout(timer)})
</script>
<style scoped>.trace{max-height:48vh;overflow:auto;background:var(--bar);padding:18px}</style>
