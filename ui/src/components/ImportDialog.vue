<template>
<Dialog v-model:visible="show" header="Import recordings" modal :draggable="false">
<form class="stack" @submit.prevent="upload(false)">
    <label class="drop" @dragover.prevent @drop.prevent="choose($event.dataTransfer?.files)">
        <IconUpload :size="30"/>Drop recordings or browse
        <small>.cast, .rec, .asciinema, .session, XML or event logs</small>
        <input multiple type="file" @change="choose(($event.target as HTMLInputElement).files)">
    </label>
    <details>
        <summary>Import a folder</summary>
        <label>Choose a folder of recordings<input type="file" multiple webkitdirectory @change="choose(($event.target as HTMLInputElement).files,true)"></label>
    </details>
    <div v-for="(item,i) in queue" :key="i" class="stack tight">
        <div class="between"><span class="wrap">{{item.file.webkitRelativePath||item.file.name}}</span>
            <RouterLink v-if="item.result" :to="'/sessions/'+item.result">{{item.status}}</RouterLink><small v-else>{{item.status}}</small>
        </div>
        <template v-if="item.info&&!item.result">
            <small>{{clock(item.info.duration,true)}} · {{item.info.steps}} steps · {{item.info.count}} notes · {{item.info.masked}} replacements</small>
            <small v-if="!item.info.originalAvailable">Reconstructed events. Original terminal data unavailable.</small>
            <small v-if="item.info.hasAudio">Includes interview audio. Only the account owner can retrieve these tracks.</small>
            <small v-if="!item.info.canKeep">Your administrator has disabled original retention.</small>
            <small v-for="warning in item.info.warnings" :key="warning">{{warning}}</small>
            <pre>{{item.info.excerpt||'No visible terminal output'}}</pre>
            <RouterLink v-if="item.info.duplicate" :to="'/sessions/'+item.info.id">Open existing recording</RouterLink>
            <label v-if="item.info.matching&&item.info.count"><input type="checkbox" v-model="item.layer">Add these tracks to the matching recording</label>
        </template>
    </div>
    <label v-if="queue.length===1">Display name<InputText v-model="title" placeholder="Use the filename"/></label>
    <div class="grid"><label>Project<InputText v-model="project"/></label><label>Source<InputText v-model="source"/></label>
    <label>Permission<select v-model="consent"><option>Private</option><option>recorded-by-owner</option><option>consented</option><option>synthetic</option></select></label>
    <label>License<InputText v-model="license"/></label></div>
    <label><input v-model="retain" type="checkbox">Keep an original on this server for my account</label>
    <label><input v-model="separate" type="checkbox">Create a new copy even if already imported</label>
    <p class="small muted">Files go to this workspace for processing. The server filters common secrets before saving the working copy. Review it before sharing. An original can contain secrets.</p>
    <p>Importing does not start a model. You can annotate by hand or choose models afterward.</p>
    <small>Large transfers can resume for 30 minutes. If interrupted, select the same file again. The server discards unfinished transfers on restart.</small>
    <Button type="button" label="Preview without saving" :disabled="busy||!queue.length" @click="upload(true)"/>
    <Button class="primary" type="submit" :loading="busy" :disabled="!queue.some(q=>!q.result)" label="Import without analysis"/>
</form>
</Dialog>
</template>
<script setup lang="ts">
import {ref} from 'vue'
import {useRouter} from 'vue-router'
import {IconUpload} from '@tabler/icons-vue'
import Dialog from 'primevue/dialog'
import Button from 'primevue/button'
import InputText from 'primevue/inputtext'
import {transfer} from '../services/transfer'
import {clock} from '../../../shared-types/records'
import type {ImportResult} from '../../../shared-types/imports'
import {useWorkspace} from '../stores/workspace'
const show=defineModel<boolean>({required:true})
const router=useRouter(),ws=useWorkspace()
const title=ref(''),project=ref(''),source=ref('Asciinema'),license=ref('Unspecified'),consent=ref('Private'),retain=ref(false),separate=ref(false),busy=ref(false)
interface Pending {file:File;status:string;result?:string;info?:ImportResult;layer?:boolean}
const queue=ref<Pending[]>([])
/** Filter a directory selection before transmitting any bytes. */
function choose(files?:FileList|null,directory=false):void{
 if(!files||busy.value)return
 const chosen=Array.from(files).filter(f=>!directory||/\.(cast|asciinema|rec|session|jsonl|xml)$/i.test(f.name)&&!f.webkitRelativePath.split('/').some(s=>s.startsWith('.')))
 queue.value=chosen.map(file=>({file,status:'Ready'}));title.value=''
}
/** Use a bounded queue. Invalid recordings do not block later items. */
async function upload(preview:boolean):Promise<void>{
 busy.value=true
 const pending=queue.value.filter(q=>!q.result)
 async function next(){
    while(pending.length){
        const item=pending.shift()!
        try{
            const archive=item.file.name.toLowerCase().endsWith('.session')
            const options={title:title.value||item.file.name,project:project.value,source:source.value,consent:consent.value,
                license:license.value,retainOriginal:retain.value,separate:separate.value,archive,preview,
                layerInto:item.layer?item.info?.matching:undefined}
            const data=await transfer(item.file,options,percent=>{item.status=percent<100?percent+'% uploaded':'Reading recording…'})
            if(preview){item.info=data;item.status='Preview only';continue}
            item.result=data.id;item.status=data.duplicate?'Open existing':'Open recording'
        }catch(e){item.status=String(e)}
    }
 }
 try{
    await Promise.all([next(),next(),next()])
    await ws.refresh()
    if(!preview&&queue.value.length===1&&queue.value[0].result){show.value=false;const id=queue.value[0].result;queue.value=[];await router.push('/sessions/'+id+'?new=1')}
 }finally{busy.value=false}
}
</script>
<style scoped>
.drop{border:2px dashed var(--line);border-radius:8px;align-items:center;padding:24px;cursor:pointer}
.drop:hover{border-color:var(--tool)}.drop input{max-width:100%}
</style>
