<template>
 <main class="page stack">
    <p v-if="error" role="alert">{{error}}</p>
    <template v-else-if="edition">
        <div class="between"><strong>Shared guide · Edition {{edition.revision}}</strong><label><input type="checkbox" v-model="practice">Practice one step at a time</label></div>
        <div class="split">
            <Walkthrough :edition="edition" :selected="selected" :practice="practice" guest v-model:checked="checked" @select="selected=$event"/>
            <aside class="sheet stack">
                <h2>Try this on your machine</h2>
                <p>This page never runs commands. The author sees only the report you choose to send.</p>
                <p v-if="sent" role="status">Thank you. Your report is attached to this edition.</p>
                <form v-else class="stack" @submit.prevent="send">
                    <small>Step {{selected+1}} · {{edition.instructions[selected]?.title}}</small>
                    <label>Environment<input required v-model="environment" placeholder="Operating system and versions"></label>
                    <label>Outcome<select v-model="verdict"><option>unknown</option><option>pass</option><option>fail</option></select></label>
                    <label>What happened?<textarea v-model="note" placeholder="Share a brief, reviewed excerpt"></textarea></label>
                    <Button type="submit" class="primary" label="Send to the author"/>
                </form>
            </aside>
        </div>
    </template>
 </main>
</template>
<script setup lang="ts">
// External
import {onMounted,ref} from 'vue'
import {useRoute} from 'vue-router'
import Button from 'primevue/button'
// Ours
import Walkthrough from '../components/Walkthrough.vue'
import {api} from '../services/api'
import type {Edition} from '../../../shared-types/records'
const code=String(useRoute().params.code),edition=ref<Edition>(),selected=ref(0)
const practice=ref(false),checked=ref<number[]>([]),error=ref(''),sent=ref(false)
const environment=ref(''),verdict=ref('unknown'),note=ref('')
/** Only submit the fields the reader typed in the report. */
async function send():Promise<void>{
    await api.readerAttempt(code,{revision:edition.value!.revision,environment:environment.value,note:note.value,verdict:verdict.value,step:selected.value})
    sent.value=true
}
onMounted(async()=>{try{edition.value=await api.readEdition(code)}catch(e){error.value=e instanceof Error?e.message:'Guide unavailable'}})
</script>
