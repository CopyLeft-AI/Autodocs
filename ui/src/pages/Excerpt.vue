<template>
 <main class="page stack">
    <h1>Shared terminal excerpt</h1>
    <template v-if="item">
        <h2>{{item.purpose}}</h2>
        <time>{{clock(item.start,true)}} – {{clock(item.end,true)}}</time>
        <pre class="sheet">{{item.text}}</pre>
        <form v-if="!sent" class="stack" @submit.prevent="ask">
            <label>What other context do you need?<textarea v-model="text" required maxlength="500"></textarea></label>
            <div><Button type="submit" label="Ask for more context"/></div>
            <small>The recording owner will see this message. Only they can expand access.</small>
        </form>
        <p v-else>Request recorded.</p>
    </template>
    <p v-else>{{status}}</p>
 </main>
</template>
<script setup lang="ts">
// External
import {ref,onMounted} from 'vue'
import {useRoute} from 'vue-router'
import Button from 'primevue/button'
// Ours
import type {ExcerptData} from '../../../shared-types/collaboration'
import {clock} from '../../../shared-types/records'
import {api} from '../services/api'
const code=String(useRoute().params.code),item=ref<ExcerptData>(),text=ref(''),status=ref('Opening selection…'),sent=ref(false)
async function ask():Promise<void>{await api.requestExcerpt(code,text.value);sent.value=true}
onMounted(async()=>{try{item.value=await api.readExcerpt(code)}catch(e){status.value=e instanceof Error?e.message:'Selection unavailable'}})
</script>
