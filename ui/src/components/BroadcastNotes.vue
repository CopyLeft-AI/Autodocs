<template>
 <section class="stack" v-if="messages.length">
    <h3>From the live discussion</h3>
    <small>Only you can read the original messages. Save an excerpt as a note to share it with collaborators.</small>
    <article v-for="(row,index) in messages" :key="index" class="sheet stack tight">
        <button class="link" @click="emit('seek',row.at)">{{clock(row.at,true)}} · {{row.name}}</button>
        <span>{{row.text}}</span>
        <button @click="emit('quote',row)">Review as a note</button>
    </article>
 </section>
</template>
<script setup lang="ts">
// External
import {ref,onMounted} from 'vue'
// Ours
import {api} from '../services/api'
import {clock,type Message,type Session} from '../../../shared-types/records'
const props=defineProps<{session:Session}>()
const emit=defineEmits<{seek:[at:number];quote:[row:Message]}>()
const messages=ref<Message[]>([])
onMounted(async()=>{
    if(props.session.access==='owner'&&props.session.source==='Live recording')messages.value=await api.discussion(props.session)
})
</script>
