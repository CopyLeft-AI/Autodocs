<template>
 <section class="stack record">
    <fieldset class="choices">
        <legend>Where should the recording go?</legend>
        <label v-for="entry in choices" :key="entry.id">
            <input type="radio" name="destination" :value="entry.id" v-model="mode" @change="control=false">
            <span>{{entry.title}}<small>{{entry.hint}}</small></span>
        </label>
    </fieldset>
    <template v-if="account">
        <h3>Connect this terminal once</h3>
        <div class="row"><label><input type="radio" v-model="signIn" value="token">Device token</label>
        <label><input type="radio" v-model="signIn" value="password">Password</label></div>
        <p v-if="signIn==='token'">In Account, open Connect a terminal and issue a token. Paste it at the terminal prompt. This also works with single sign-on.</p>
        <div class="row"><pre class="fill">{{login}}</pre><Button class="quiet" label="Copy sign-in command" @click="copy(login)"/></div>
        <p v-if="loopback" class="warning">This address works only on this computer. Use a server your guest can reach to invite someone elsewhere.</p>
    </template>
    <label v-if="mode!=='account'">File name<input v-model="filename" maxlength="160" placeholder="task.cast"></label>
    <label v-if="mode!=='asciinema'">Recording title<input v-model="title" maxlength="160" placeholder="Terminal session"></label>
    <label v-if="mode==='both'"><input type="checkbox" v-model="control">Share keyboard control</label>
    <p v-if="account&&control" class="warning">Anyone with this link can run commands with your permissions and see unredacted live output.</p>
    <p v-else-if="account">The terminal will print a view-only invitation.</p>
    <p v-else>After recording, select Import in the library and choose the cast file.</p>
    <small>Terminal output includes echoed text. Keep passwords and other private material off screen.</small>
    <div class="row"><pre class="fill">{{command}}</pre><Button class="primary" label="Copy recording command" @click="copy(command)"/></div>
    <small v-if="mode!=='asciinema'">Press Ctrl+] then P to pause, V for a private interval, M for a mark or S for status. Repeat P or V to resume. To record edits to a specific text file, add --watch-file and the path.</small>
    <small>Exit the recorded shell when you finish.</small>
 </section>
</template>
<script setup lang="ts">
// External
import {computed,ref} from 'vue'
import Button from 'primevue/button'
// Ours
import {notify} from '../services/status'

const props=defineProps<{email:string}>()
const choices=[
    {id:'asciinema',title:'Asciinema',hint:'Save a .cast with the Asciinema recorder.'},
    {id:'file',title:'AutoDocs file',hint:'Keep a local .cast. No account needed.'},
    {id:'account',title:'Account only',hint:'Get a live link. No local recovery if disconnected.'},
    {id:'both',title:'Account and file',hint:'Share a link and keep a local cast and recovery file.'}
] as const
const mode=ref<typeof choices[number]['id']>('asciinema')
const control=ref(false)
const filename=ref('task.cast'),title=ref(''),signIn=ref('token')
const loopback=['localhost','127.0.0.1','[::1]'].includes(location.hostname)
const account=computed(()=>mode.value==='account'||mode.value==='both')
/** Quote user-provided arguments for a POSIX shell and keep pasted commands on one line. */
function quote(text:string):string{
    return "'"+text.replace(/[\x00-\x1f\x7f]/g,' ').replaceAll("'","'\"'\"'")+"'"
}
const prefix='autodocs --server '+quote(location.origin)
const login=computed(()=>prefix+(signIn.value==='token'?' connect':' login '+quote(props.email)))
const command=computed(()=>{
    const name=filename.value.trim()||'task.cast'
    const file=quote(name.startsWith('-')?'./'+name:name)
    if(mode.value==='asciinema')return 'asciinema rec '+file
    const base=account.value?prefix:'autodocs'
    const target=mode.value==='account'?'--account':(mode.value==='both'?(control.value?'--live --control ':'--live '):'')+'--output '+file
    return base+' record '+target+(title.value.trim()?' --title='+quote(title.value.trim()):'')
})
/** Keep the exact command selectable if the site cannot access the clipboard. */
async function copy(text:string):Promise<void>{
    try{await navigator.clipboard.writeText(text);notify('Command copied')}
    catch{notify(new Error('Select the command and copy it manually. Clipboard access is unavailable here.'))}
}
</script>
<style scoped>
.record{max-width:620px}
.choices{border:0;padding:0;display:grid;grid-template-columns:1fr 1fr;gap:8px;min-width:0}
.choices legend{margin-bottom:10px}
.choices label{display:flex;flex-direction:row;align-items:flex-start;gap:8px;cursor:pointer;border:1px solid var(--line);border-radius:8px;padding:12px}
.choices label:has(input:checked){border-color:var(--action);background:var(--raised)}
.choices small{display:block;line-height:1.45;margin-top:3px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;min-width:13ch}
.warning{color:var(--action)}
@media(max-width:530px){.choices{grid-template-columns:1fr}}
</style>
