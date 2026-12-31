<template>
 <main class="page stack reply">
    <article v-if="done" class="sheet stack"><h1>Answer recorded</h1><p>The owner will see your reply beside the question. This invitation is now closed.</p></article>
    <p v-else-if="problem" role="alert">{{problem}}</p>
    <form v-else-if="question" class="sheet stack" @submit.prevent="send">
        <small>Question about the terminal at {{clock(question.at,true)}}</small>
        <h1>{{question.text}}</h1>
        <pre v-if="question.excerpt">{{question.excerpt}}</pre>
        <label>Your name<InputText v-model="name" required maxlength="64" autocomplete="name"/></label>
        <div class="stack tight">
            <button type="button" v-for="(v,i) of question.options" :key="i" :class="{active:answer===v}" @click="answer=v"><strong>{{String.fromCharCode(i+65)}}</strong> {{v}}</button>
            <button type="button" @click="answer='I don’t know'">I don’t know</button>
        </div>
        <label>Choose above or write your own answer<textarea rows="4" required v-model="answer" maxlength="16000"></textarea></label>
        <small>Your name and reply are attached to the recording. Anyone with access to it can read them.</small>
        <Button type="submit" class="primary" label="Send answer" :loading="pending" :disabled="!name.trim()||!answer.trim()"/>
    </form>
 </main>
</template>
<script setup lang="ts">
// External
import {ref,onMounted} from 'vue'
import {useRoute} from 'vue-router'
import InputText from 'primevue/inputtext'
import Button from 'primevue/button'
// Ours
import {api} from '../services/api'
import type {Followup} from '../../../shared-types/collaboration'
import {clock} from '../../../shared-types/records'
const code=String(useRoute().params.code)
const name=ref(''),answer=ref(''),problem=ref(''),pending=ref(false),done=ref(false)
const question=ref<Followup>()
onMounted(async()=>{
    try{question.value=await api.followup(code)}
    catch(e){problem.value=e instanceof Error?e.message:'Question unavailable'}
})
/** A reply consumes the invitation. Do not retry failed writes automatically. */
async function send():Promise<void>{
    pending.value=true
    try{await api.reply(code,name.value,answer.value);done.value=true}
    finally{pending.value=false}
}
</script>
<style scoped>
.reply{max-width:620px;margin:6vh auto}.reply button{justify-content:flex-start}.reply h1{font-size:clamp(22px,4vw,32px);line-height:1.24}
</style>
