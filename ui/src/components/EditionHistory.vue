<template>
 <section class="stack">
    <h2>Last reported outcome</h2>
    <div v-if="environments.length" class="matrix">
        <table>
            <thead><tr><th>Environment</th><th v-for="v of versions" :key="v.revision">Revision {{v.revision}}</th></tr></thead>
            <tbody><tr v-for="e of environments" :key="e"><th>{{e}}</th>
                <td v-for="v of versions" :key="v.revision">
                    <template v-if="latest(e,v)">
                        <button class="link" @click="chosen=latest(e,v)">{{latest(e,v)?.verdict}}</button>
                        <small>{{latest(e,v)?.at.slice(0,10)}}</small>
                    </template>
                    <small v-else>Untested</small>
                </td>
            </tr></tbody>
        </table>
    </div>
    <div class="sheet stack" v-if="chosen">
        <strong>{{chosen.who}} · {{chosen.environment}} · {{chosen.verdict}}</strong>
        <p>{{chosen.note}}</p>
        <small v-if="chosen.divergence!==undefined">First mismatch at step {{chosen.divergence+1}}</small>
        <RouterLink v-if="chosen.recording&&original" :to="'/compare/'+original+'/'+chosen.recording">Compare source and repeat</RouterLink>
    </div>
    <details v-if="versions.length>1">
        <summary>Compare two editions</summary>
        <div class="grid">
            <label v-for="(_,i) of pair" :key="i">{{i?'After':'Before'}}
                <select v-model.number="pair[i]">
                    <option v-for="v of versions" :key="v.revision" :value="v.revision">{{v.revision}} · {{v.title}}</option>
                </select>
            </label>
        </div>
        <p v-if="!differences.length">No changes in the instructions.</p>
        <div class="grid sheet" v-for="row of differences" :key="row.id">
            <pre>{{row.before||'Added in the other edition'}}</pre>
            <pre>{{row.after||'Removed in this edition'}}</pre>
        </div>
    </details>
 </section>
</template>
<script setup lang="ts">
// External
import {ref,computed} from 'vue'
// Ours
import type {Guide,Edition,Attempt} from '../../../shared-types/records'
const props=defineProps<{guide:Guide}>()
const versions=computed(()=>[...props.guide.editions,...(props.guide.published===props.guide.revision?[]:[props.guide])])
const environments=computed(()=>Array.from(new Set(props.guide.attempts.map(v=>v.environment))))
const chosen=ref<Attempt>()
const latest=(env:string,v:Edition)=>props.guide.attempts.findLast(a=>a.environment===env&&a.revision===v.revision)
const original=computed(()=>versions.value.find(v=>v.revision===chosen.value?.revision)?.instructions.find(i=>i.sources.length)?.sources[0]?.session)
const pair=ref([versions.value[0]?.revision,versions.value.at(-1)?.revision])
/** A stable step ID keeps a moved or rewritten instruction paired with its predecessor. */
function rows(revision:number|undefined):Map<string,string>{
    const selected=versions.value.find(v=>v.revision===revision)
    return new Map(selected?.instructions.map((v,i)=>[v.id??String(i),[String(i+1)+' · '+v.branch,v.title,v.command,v.detail,v.expected,v.reason,v.check].filter(Boolean).join('\n')]))
}
const differences=computed(()=>{
    const a=rows(pair.value[0]),b=rows(pair.value[1])
    return Array.from(new Set([...a.keys(),...b.keys()])).filter(id=>a.get(id)!==b.get(id)).map(id=>({id,before:a.get(id),after:b.get(id)}))
})
</script>
<style scoped>
.matrix{max-width:100%;overflow:auto}th,td{text-align:left;padding:9px 16px;border-bottom:1px solid var(--line)}td small{white-space:nowrap;display:block}
</style>
