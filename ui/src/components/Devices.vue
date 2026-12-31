<template>
 <details>
    <summary>Connect a terminal</summary>
    <form class="stack" @submit.prevent="issue">
        <p>Use your signed-in account on a computer that has the Rust recorder. This works with single sign-on.</p>
        <label>Device label<InputText v-model="label" required maxlength="80" placeholder="Work laptop"/></label>
        <label>Valid for days<input v-model.number="days" type="number" min="1" max="90" required></label>
        <Button type="submit" label="Issue terminal token"/>
    </form>
    <div v-if="value" class="sheet stack">
        <p>This token gives full account access. Paste it only into the prompt shown by this command.</p>
        <pre>autodocs --server {{origin}} connect</pre>
        <label>Shown once<input readonly :value="value" @focus="($event.target as HTMLInputElement).select()"></label>
        <div class="row"><Button label="Copy token" @click="copy"/><Button label="Hide" @click="value=''"/></div>
    </div>
    <article v-for="d in devices" :key="d.id" class="between">
        <span>{{d.label}} · expires {{new Date(d.expires).toISOString().slice(0,10)}}</span>
        <Button class="danger" label="Revoke" @click="revoke(d.id)"/>
    </article>
 </details>
</template>
<script setup lang="ts">
// External
import {ref,onMounted} from 'vue'
import InputText from 'primevue/inputtext'
import Button from 'primevue/button'
// Ours
import {api} from '../services/api'
import {notify} from '../services/status'
const devices=ref<Awaited<ReturnType<typeof api.devices>>>([])
const origin=location.origin,label=ref(''),days=ref(14),value=ref('')
async function refresh():Promise<void>{devices.value=await api.devices()}
async function issue():Promise<void>{
    value.value=''
    const grant=await api.device(label.value,days.value)
    value.value=grant.token
    await refresh()
}
async function copy():Promise<void>{await navigator.clipboard.writeText(value.value);notify('Token copied')}
async function revoke(id:string):Promise<void>{await api.revoke_device(id);value.value='';await refresh()}
onMounted(refresh)
</script>
