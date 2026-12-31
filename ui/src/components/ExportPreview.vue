<template>
 <details class="sheet">
    <summary>Review downloads and automation</summary>
    <div class="stack">
        <p>Commands require their own approval. Only an accepted success linked to a recorded event can be included. Editing the note removes that permission.</p>
        <label>Approved note
            <select v-model="note" @change="event='';digest=''">
                <option value="">Select a note</option>
                <option v-for="n of accepted" :key="n.id" :value="n.id">{{clock(n.start)}} · {{n.text.slice(0,60)}}</option>
            </select>
        </label>
        <template v-if="chosen">
            <label>Linked step<select v-model="event" @change="digest=''">
                <option value="">Choose one step</option>
                <option v-for="t of candidates" :key="t.id" :value="t.id">{{clock(t.start)}} · {{t.command||t.path}}</option>
            </select></label>
            <template v-if="step">
                <pre>{{step.diff||step.command}}</pre>
                <label v-if="step.diff">Expected starting file
                    <input type="file" @change="hash_file">
                    <small>Only a checksum leaves your browser. The script refuses a different starting file. File paths are relative to the project root.</small>
                    <code>{{digest}}</code>
                </label>
                <Button label="Approve this step for export" type="button" :disabled="!!step.diff&&!digest" @click="authorize(false)"/>
            </template>
            <Button v-if="chosen.automate" label="Withdraw approval" type="button" @click="authorize(true)"/>
        </template>
        <label>Preview<select v-model="format" @change="preview=''"><option v-for="choice in formats.filter(k=>k!=='session')" :key="choice">{{choice}}</option></select></label>
        <Button type="button" label="Load preview" @click="load"/>
        <pre v-if="preview">{{preview}}</pre>
        <small v-if="format==='tintin'">TinTin++ v1 creates a manual checklist. Load it in a fresh session, run each check separately and type adreport to see the results. Reading it again clears your answers.</small>
        <small v-else>Review manual steps and the target environment. Bash defaults to a dry run. The Dockerfile requires an explicit APPLY build argument to run commands.</small>
    </div>
 </details>
</template>
<script setup lang="ts">
// External
import {ref,computed,watch} from 'vue'
import Button from 'primevue/button'
// Ours
import {clock,formats,type Session} from '../../../shared-types/records'
import {api} from '../services/api'
const props=defineProps<{s:Session}>()
const emit=defineEmits<{reload:[]}>()
const note=ref(''),event=ref(''),format=ref('bash'),digest=ref(''),preview=ref('')
const accepted=computed(()=>props.s.notes.filter(n=>n.automate||n.editor&&n.status==='accepted'&&n.result==='success'&&n.text!=='[PRIVATE]'))
const chosen=computed(()=>accepted.value.find(n=>n.id===note.value))
const candidates=computed(()=>props.s.steps.filter(t=>chosen.value?.evidence.includes(t.id)))
const step=computed(()=>candidates.value.find(v=>v.id===event.value))
/** The original file never leaves the browser. Pin the exact bytes before exporting a patch. */
async function hash_file(e:Event):Promise<void>{
    digest.value=''
    const file=(e.target as HTMLInputElement).files?.[0],id=event.value
    if(!file)return
    if(file.size>64*1024*1024)throw new Error('Choose a starting file under 64 MiB')
    const bytes=await crypto.subtle.digest('SHA-256',await file.arrayBuffer())
    if(id===event.value)digest.value=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('')
}
/** Grant one line or patch per note, without contacting any execution service. */
async function authorize(withdraw:boolean):Promise<void>{
    await api.automation(props.s,{note:note.value,event:withdraw?'':event.value,preimage:digest.value||undefined})
    emit('reload')
}
/** A stale preview is removed on every revision. */
async function load():Promise<void>{
    const revision=props.s.revision,kind=format.value
    const response=await api.preview(props.s,kind)
    if(revision===props.s.revision&&kind===format.value)preview.value=response.content
}
watch(()=>props.s.revision,()=>{preview.value=''})
</script>
<style scoped>select{width:100%}pre{max-height:350px;overflow:auto}code{overflow-wrap:anywhere}</style>
