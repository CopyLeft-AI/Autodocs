<template>
 <section class="stack">
    <h2>Train a local outcome classifier</h2>
    <p>Use reviewed examples to predict success, failure and partial results. The classifier learns word frequencies. It does not replace the description model. Only owned recordings with training permission, consent and a supported license appear here.</p>
    <label><input type="checkbox" v-model="synthetic" @change="refresh">Use synthetic examples only</label>
    <div v-if="!rows.length" class="sheet">No eligible examples. Check permissions in recording details, then accept annotations with a known outcome.</div>
    <div v-for="row of rows" :key="row.id" class="between">
        <RouterLink :to="'/sessions/'+row.id">{{row.title}}</RouterLink>
        <small>{{row.count}} examples · {{row.partition}} · family {{row.family}}</small>
    </div>
    <small>Related sessions and recordings with the same project or goal stay together. The held-out group does not influence training.</small>
    <form class="row" @submit.prevent="train">
        <InputText required v-model="name" placeholder="Candidate name" aria-label="Candidate name"/>
        <Button type="submit" class="primary" label="Train candidate" :disabled="!rows.length||!name.trim()"/>
    </form>
    <article v-for="entry of candidates" :key="entry.id" class="sheet stack">
        <div class="between"><h3>{{entry.name}}</h3><span v-if="entry.active" class="good">Active</span></div>
        <small>{{entry.created}} · {{entry.machine}}</small>
        <p v-for="s of entry.scores" :key="s.partition">{{s.partition}} · {{s.total?s.correct+' correct outcomes from '+s.total+' examples. Rules got '+s.baseline+' correct.':'No examples. Accuracy unknown.'}}</p>
        <details><summary>Training record</summary>
            <code>{{entry.fingerprint}}</code>
            <p v-for="r of entry.examples" :key="r.id">{{r.title}} · revision {{r.revision}} · {{r.partition}}</p>
        </details>
        <p>{{entry.reason}}</p>
        <Button v-if="!entry.active" label="Select this version" @click="promote(entry)"/>
        <div class="actions" v-else>
            <select v-model="target" aria-label="Apply classifier to"><option value="">Choose a recording</option><option v-for="s of ws.items.filter(s=>s.access==='owner'&&!s.live)" :key="s.id" :value="s.id">{{s.title}}</option></select>
            <Button label="Add predictions as a timeline" :disabled="!target" @click="apply"/>
        </div>
    </article>
 </section>
</template>
<script setup lang="ts">
// External
import {ref,onMounted} from 'vue'
import {useRouter} from 'vue-router'
import InputText from 'primevue/inputtext'
import Button from 'primevue/button'
// Ours
import {api} from '../services/api'
import {useWorkspace} from '../stores/workspace'
import type {Candidate,ExampleCount} from '../../../shared-types/evaluation'
const ws=useWorkspace(),router=useRouter()
const name=ref(''),target=ref(''),synthetic=ref(false)
const candidates=ref<Candidate[]>([]),rows=ref<ExampleCount[]>([])
async function refresh():Promise<void>{const r=await api.experiments(synthetic.value);rows.value=r.rows;candidates.value=r.candidates}
async function train():Promise<void>{await api.train(name.value,synthetic.value);name.value='';await refresh()}
async function promote(entry:Candidate):Promise<void>{
    const reason=prompt('Why select '+entry.name+'? You can return to an earlier version later.')
    if(!reason?.trim())return
    await api.promote(entry.id,reason)
    await refresh()
}
async function apply():Promise<void>{await api.classify(target.value);await router.push('/sessions/'+target.value)}
onMounted(refresh)
</script>
