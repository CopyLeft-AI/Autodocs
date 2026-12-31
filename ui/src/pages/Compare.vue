<template>
<main class="page stack">
 <div class="between"><h1>Compare recordings</h1><RouterLink :to="'/sessions/'+id">Return to session</RouterLink></div>
 <div class="row">
   <label class="fill">Original<select v-model="id" @change="load"><option v-for="s in ws.items" :key="s.id" :value="s.id">{{s.title}}</option></select></label>
   <label class="fill">Compare with<select v-model="other" @change="load"><option value="">Choose a recording</option><option v-for="s in ws.items" :key="s.id" :value="s.id">{{s.title}}</option></select></label>
 </div>
 <template v-if="left&&right">
    <details class="sheet">
        <summary>Line up steps manually · {{anchors.length}} matched</summary>
        <p>Pick corresponding steps from top to bottom. AutoDocs keeps the order of both recordings and aligns the gaps automatically.</p>
        <div class="grid">
            <label>First recording<select v-model="a"><option value="">Choose a step</option><option v-for="e of available(left,'a')" :key="e.id" :value="e.id">{{clock(e.start)}} · {{e.command||e.path||'Output'}}</option></select></label>
            <label>Second recording<select v-model="b"><option value="">Choose a step</option><option v-for="e of available(right,'b')" :key="e.id" :value="e.id">{{clock(e.start)}} · {{e.command||e.path||'Output'}}</option></select></label>
        </div>
        <div class="actions">
            <button :disabled="!a||!b" @click="anchors.push({a,b});a=b=''">Align selected steps</button>
            <button :disabled="!anchors.length" @click="anchors.pop();a=b=''">Remove last match</button>
        </div>
    </details>
    <div v-if="left.access==='owner'&&right.access==='owner'&&id!==other" class="row">
        <button class="primary" @click="merge">Make a combined guide</button>
        <small>Use the second recording as the main procedure. Keep different steps and failures from the first.</small>
    </div>
    <div class="between"><p>{{left.environment||'Unknown environment'}} / {{right.environment||'Unknown environment'}}</p><label><input type="checkbox" v-model="hide">Hide identical steps</label></div>
    <div class="comparison scroll">
      <div v-for="(pair,i) of rows" :key="i" class="pair">
         <article v-for="(step,side) of pair" :key="side" class="stack tight">
            <template v-if="step">
                <RouterLink :to="'/sessions/'+(side?other:id)+'?at='+step.start">{{clock(step.start)}} · {{step.command||'Output'}}</RouterLink>
                <small>{{step.exit===null?'Exit status unknown':'Exit status '+step.exit}}</small>
                <pre>{{step.diff||step.output}}</pre>
            </template>
            <small v-else>Only in the other recording</small>
         </article>
      </div>
    </div>
 </template>
</main>
</template>
<script setup lang="ts">
import {computed,onMounted,ref} from 'vue'
import {useRoute,useRouter} from 'vue-router'
import {clock,type Session} from '../../../shared-types/records'
import {align_with,type Match} from '../../../shared-types/align'
import {api} from '../services/api'
import {useWorkspace} from '../stores/workspace'
const ws=useWorkspace(),route=useRoute(),id=ref(String(route.params.id)),other=ref(String(route.params.other||'')),hide=ref(false)
const left=ref<Session>(),right=ref<Session>()
const router=useRouter()
/** Combine evidence without changing either recording. */
async function merge():Promise<void>{const g=await api.draft(id.value,other.value,anchors.value);await router.push('/guides/'+g.id)}
const anchors=ref<Match[]>([]),a=ref(''),b=ref('')
const rows=computed(()=>align_with(left.value?.steps??[],right.value?.steps??[],anchors.value).filter(([a,b])=>!hide.value||!a||!b||a.exit!==b.exit||a.command!==b.command||a.output!==b.output||a.diff!==b.diff))
/** Only later steps can be anchored, preventing contradictory matches. */
function available(s:Session,side:'a'|'b'){
    const last=anchors.value.at(-1)?.[side]
    return s.steps.slice(last?s.steps.findIndex(t=>t.id===last)+1:0)
}
let sequence=0
async function load(){
    const current=++sequence
    anchors.value=[];a.value=b.value=''
    left.value=right.value=undefined
    const [one,two]=await Promise.all([api.open(id.value),other.value?api.open(other.value):undefined])
    if(current===sequence){left.value=one;right.value=two}
}
onMounted(load)
</script>
<style scoped>.pair{display:grid;grid-template-columns:repeat(2,minmax(280px,1fr));min-width:560px;border-bottom:1px solid var(--line)}.pair article{padding:16px;min-width:0}.pair article+article{background:var(--panel)}.pair pre{max-height:250px;overflow:auto}</style>
