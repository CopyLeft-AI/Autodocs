<template>
 <section class="stack tight">
    <div class="between"><h3>LibreCode submission</h3><button type="button" class="quiet" @click="refresh">Check again</button></div>
    <small v-if="issues===undefined">Checking files and permissions…</small>
    <template v-else>
        <ol v-if="issues.length"><li v-for="item of issues" :key="item">{{item}}</li></ol>
        <a v-else :href="base" class="btn primary">Download submission</a>
        <a :href="base+'?draft=1'" class="btn">Save draft .session</a>
        <small>Archives include interview audio and transcripts. Review consent and licensing before you send one.</small>
    </template>
 </section>
</template>
<script setup lang="ts">
// External
import {ref,onMounted,watch} from 'vue'
// Ours
import type {Session} from '../../../shared-types/records'
import {api} from '../services/api'
const props=defineProps<{session:Session}>()
const issues=ref<string[]>()
const base='/api/sessions/'+props.session.id+'/export/session'
/** Recheck server-side after uploading speaker tracks or answering questions. */
async function refresh():Promise<void>{
    issues.value=(await api.contribution(props.session)).issues
}
onMounted(refresh)
watch(()=>props.session.revision,refresh)
</script>
