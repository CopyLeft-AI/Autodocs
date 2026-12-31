<template>
 <section class="stack">
    <h3>Review annotations</h3>
    <div class="grid">
        <label>Timeline<select v-model="layer"><option value="">All</option><option v-for="l of session.layers" :key="l.id" :value="l.id">{{l.name}}</option></select></label>
        <label>Status<select v-model="status"><option value="">All</option><option v-for="s of statuses" :key="s">{{s}}</option></select></label>
    </div>
    <label><input type="checkbox" v-model="disagreement">Conflicting outcomes only</label>
    <small>{{rows.length}} notes · {{checked.length}} selected</small>
    <div class="actions" v-if="session.access!=='viewer'">
        <button :disabled="!checked.length" @click="decide('accepted')">Accept</button>
        <button :disabled="!checked.length" @click="decide('rejected')">Reject</button>
        <button :disabled="!checked.length" @click="decide('deferred')">Later</button>
    </div>
    <article v-for="n of rows.slice(0,shown)" :key="n.id" class="stack tight">
        <div class="row">
            <input v-if="session.access!=='viewer'" :aria-label="'Select note at '+clock(n.start)" type="checkbox" :value="n.id" v-model="chosen" :disabled="n.text==='[PRIVATE]'">
            <button class="link" @click="emit('select',n)">{{clock(n.start)}} · {{n.result}}</button>
            <small v-if="conflicting(n)" class="action">Disputed</small>
        </div>
        <button class="quiet wrap" @click="emit('select',n)">{{n.text}}</button>
        <small>{{n.author}} · {{n.status}}</small>
        <hr>
    </article>
    <button v-if="shown<rows.length" @click="shown+=60">Show more notes</button>
    <small v-if="!rows.length">No matching annotations.</small>
 </section>
</template>
<script setup lang="ts">
// External
import {ref,computed} from 'vue'
// Ours
import {clock,type Session,type Note} from '../../../shared-types/records'
import type {TimelineAction} from '../../../shared-types/changes'
const props=defineProps<{session:Session}>(),emit=defineEmits<{select:[n:Note];action:[input:TimelineAction]}>()
const statuses=['pending','accepted','rejected','deferred']
const layer=ref(''),status=ref('pending'),chosen=ref<string[]>([]),disagreement=ref(false),shown=ref(60)
const keys=(n:Note)=>n.evidence.length?n.evidence:['time:'+n.start]
const outcomes=computed(()=>{
    const map=new Map<string,Set<string>>()
    for(const n of props.session.notes){
        if(n.status==='rejected'||n.text==='[PRIVATE]'||n.result==='unknown')continue
        for(const key of keys(n)){
            const set=map.get(key)??new Set()
            set.add(n.result)
            map.set(key,set)
        }
    }
    return map
})
const conflicting=(n:Note)=>keys(n).some(key=>(outcomes.value.get(key)?.size??0)>1)
const priority=(n:Note)=>n.text==='[PRIVATE]'?4:conflicting(n)?3:n.kind==='mistake'?2:n.result==='unknown'?1:0
const rows=computed(()=>props.session.notes.filter(n=>(!layer.value||n.layer===layer.value)&&(!status.value||n.status===status.value)
    &&(!disagreement.value||conflicting(n))).sort((a,b)=>priority(b)-priority(a)||a.start-b.start))
const checked=computed(()=>rows.value.filter(n=>chosen.value.includes(n.id)&&n.text!=='[PRIVATE]').map(n=>n.id))
/** Apply one optimistic edit to just the selected and currently visible records. */
function decide(status:'accepted'|'rejected'|'deferred'):void{
    if(!confirm('Set '+checked.value.length+' selected notes to '+status+'?'))return
    emit('action',{action:'decision',ids:checked.value,status})
    chosen.value=[]
}
</script>
<style scoped>select{width:100%}article button{text-align:left;justify-content:start;padding-left:0}</style>
