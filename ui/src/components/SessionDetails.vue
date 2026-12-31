<template>
<form class="stack" @submit.prevent="submit">
 <h3>Recording details</h3>
 <p v-for="item of s.importWarnings" :key="item" role="status">{{item}}</p>
 <small>Version {{s.recording.version}} · {{s.recording.width}} × {{s.recording.height}} · {{s.masked}} replacements</small>
 <p v-if="s.recording.reconstructed" class="action">Reconstructed from events. The original terminal screen is unavailable.</p>
 <fieldset :disabled="s.access!=='owner'" class="stack">
 <label>Title<InputText required v-model="data.title"/></label>
 <label>Project<InputText v-model="data.project"/></label>
 <label>Collection tags, separated by commas<InputText v-model="tags"/></label>
 <label>Goal<textarea v-model="data.mission"></textarea></label>
 <label>Intended plan<textarea v-model="data.plan"></textarea></label>
 <label>Environment<InputText v-model="data.environment"/></label>
 <label>Checks, one per line<textarea v-model="checks"></textarea></label>
 <label>Permission<select v-model="data.consent"><option>Private</option><option>recorded-by-owner</option><option>consented</option><option>synthetic</option></select></label>
 <label>License<InputText v-model="data.license" placeholder="For example CC-BY-4.0"/></label>
 <label><input type="checkbox" v-model="data.training">Allow training export</label>
 <label><input type="checkbox" v-model="data.allowCloud">Allow approved remote models</label>
 <Button v-if="s.access==='owner'" class="primary" label="Save changes" type="submit"/>
 </fieldset>
 <h3>Download</h3>
 <ExportPreview v-if="s.access==='owner'" :s="s" @reload="emit('reload')"/>
 <div class="actions">
    <a v-if="s.kept&&s.access==='owner'" :href="base+'/cast?mode=original'" class="btn">Original</a>
    <a :href="base+'/cast?mode=clean'" class="btn">Clean .cast</a>
    <a :href="base+'/cast?mode=annotated'" class="btn">Annotated .cast</a>
    <a v-for="format in choices" :key="format" :href="base+'/export/'+format" class="btn">{{format}}</a>
 </div>
 <small v-if="!s.kept">No original was retained. The clean and annotated copies omit input keystrokes.</small>
 <Contribution v-if="s.access==='owner'" :session="s"/>
</form>
</template>
<script setup lang="ts">
import {ref,reactive,computed} from 'vue'
import Button from 'primevue/button'
import InputText from 'primevue/inputtext'
import {formats,type Session} from '../../../shared-types/records'
import {api} from '../services/api'
import {notify} from '../services/status'
import Contribution from './Contribution.vue'
import ExportPreview from './ExportPreview.vue'
const props=defineProps<{s:Session}>(),emit=defineEmits<{reload:[]}>()
const base='/api/sessions/'+props.s.id
const choices=computed(()=>formats.filter(f=>f!=='session'&&(f!=='training'||props.s.access==='owner'&&props.s.training)&&(!['bash','dockerfile'].includes(f)||props.s.notes.some(n=>n.status==='accepted'))))
const {title,mission,plan,environment,project,license,consent,training,allowCloud}=props.s
const data=reactive({title,mission,plan,environment,project,license,consent,training,allowCloud})
const checks=ref(props.s.checks.join('\n'))
const tags=ref(props.s.tags.join(', '))
async function submit(){
    await api.update(props.s,{...data,tags:[...new Set(tags.value.split(',').map(t=>t.trim()).filter(Boolean))],checks:checks.value.split('\n').filter(Boolean)})
    notify('Details saved');emit('reload')
}
</script>
<style scoped>fieldset{border:0;padding:0;min-width:0;margin:0}</style>
