<template>
 <details>
    <summary>Share just the selected text</summary>
    <form class="stack" @submit.prevent="publish" @input="preview=undefined;link=''">
        <small>Anyone with this link can read the excerpt. Editing the recording invalidates the link.</small>
        <label>Purpose<InputText required v-model="purpose" maxlength="200"/></label>
        <div class="grid">
            <label>From seconds<input type="number" step="any" min="0" v-model.number="start"></label>
            <label>To seconds<input type="number" step="any" :min="start" :max="session.duration" v-model.number="end"></label>
            <label>Days until expiry<input type="number" min="1" max="30" v-model.number="days"></label>
        </div>
        <Button type="button" label="Preview as recipient" @click="load"/>
        <template v-if="preview">
            <h3>{{preview.purpose}}</h3>
            <pre>{{preview.text}}</pre>
            <Button v-if="!link" type="submit" label="Create excerpt link" class="primary"/>
            <label v-else>Excerpt link<InputText readonly :value="link" @focus="($event.target as HTMLInputElement).select()"/></label>
        </template>
    </form>
    <div v-for="grant of grants" :key="grant.id" class="sheet stack tight">
        <strong>{{grant.purpose}}</strong>
        <small>{{clock(grant.start)}} – {{clock(grant.end)}} · {{grant.revision!==session.revision||grant.until<Date.now()?'Inactive':'Expires '+new Date(grant.until).toISOString().slice(0,10)}}</small>
        <p v-if="grant.request">Request from reader · {{grant.request}}</p>
        <Button label="Revoke excerpt" type="button" @click="revoke(grant.id)"/>
    </div>
 </details>
</template>
<script setup lang="ts">
// External
import {ref,onMounted} from 'vue'
import Button from 'primevue/button'
import InputText from 'primevue/inputtext'
// Ours
import {api} from '../services/api'
import {clock,type Session} from '../../../shared-types/records'
import type {ExcerptGrant,ExcerptData} from '../../../shared-types/collaboration'
const props=defineProps<{session:Session;a:number;b:number}>()
const start=ref(props.a),end=ref(props.b),days=ref(2),purpose=ref('Review this output')
const grants=ref<ExcerptGrant[]>([]),preview=ref<ExcerptData>(),link=ref('')
const input=()=>({start:start.value,end:end.value,purpose:purpose.value,revision:props.session.revision,days:days.value})
async function refresh():Promise<void>{grants.value=await api.excerpts(props.session)}
async function load():Promise<void>{
    const values=input()
    const result=await api.previewExcerpt(props.session,values)
    if(JSON.stringify(values)===JSON.stringify(input()))preview.value=result
}
async function publish():Promise<void>{
    if(!preview.value)return
    link.value=(await api.shareExcerpt(props.session,input())).url
    await refresh()
}
async function revoke(id:string):Promise<void>{await api.revokeExcerpt(props.session,id);link.value='';await refresh()}
onMounted(refresh)
</script>
<style scoped>pre{max-height:230px;overflow:auto}</style>
