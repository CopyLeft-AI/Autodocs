<template>
 <aside class="stack">
    <h3>Reference documents</h3>
    <p class="muted">Index selected files alongside recordings. Text goes to your workspace. Review confidential files first. PDFs and images require local Docling.</p>
    <label>Add files<input type="file" multiple @change="index"></label>
    <details>
        <summary>Import or watch a folder</summary>
        <div class="stack">
            <label>Import once<input type="file" multiple webkitdirectory @change="index"></label>
            <small>A watch runs while this page is open. It includes text, Markdown, configuration, PDFs, images and common data formats in subfolders. Hidden paths and build folders are excluded.</small>
            <Button v-if="can_watch" :label="watching?'Stop watching':'Choose folder and watch'" @click="toggle"/>
            <small v-else>Your browser supports one-time folder uploads only.</small>
        </div>
    </details>
    <small role="status">{{status}}</small>
    <p v-for="warning in warnings" :key="warning">{{warning}}</p>
    <div class="between" v-for="doc of docs" :key="doc.id">
        <RouterLink :to="'/documents/'+doc.id">{{doc.path}} <small>r{{doc.revision}}</small></RouterLink>
        <button class="quiet" :aria-label="'Remove '+doc.path" @click="remove(doc.id)"><IconTrash/></button>
    </div>
    <details>
        <summary>Recent document changes</summary>
        <article class="stack tight" v-for="c of changes" :key="c.id">
            <small>{{c.created.slice(0,19).replace('T',' ')}} UTC · {{c.action}}</small>
            <RouterLink v-if="c.action!=='removed'" :to="'/documents/'+c.id">{{c.path}} · r{{c.revision}}</RouterLink>
            <span v-else>{{c.path}}</span>
            <RouterLink v-if="c.previous" :to="'/documents/'+c.previous">Previous version</RouterLink>
            <pre v-if="c.changes?.length">{{c.changes.join('\n')}}</pre>
        </article>
    </details>
 </aside>
</template>
<script setup lang="ts">
// External
import {onMounted,onBeforeUnmount,ref} from 'vue'
import {IconTrash} from '@tabler/icons-vue'
import Button from 'primevue/button'
// Ours
import {api} from '../services/api'
import {notify} from '../services/status'
import {can_watch,choose_folder,upload_document} from '../services/directory'
import type {DocumentInfo,Change} from '../../../shared-types/search'
const emit=defineEmits<{changed:[]}>()
const docs=ref<DocumentInfo[]>([]),changes=ref<Change[]>([])
const watching=ref(false),warnings=ref<string[]>([]),status=ref('')
let timer=0,controller:AbortController|undefined
let active=true
/** Show stored versions independently of the active remote search. */
async function refresh():Promise<void>{[docs.value,changes.value]=await Promise.all([api.documents(),api.changes()])}
/** A failed document does not prevent other files from arriving. */
async function index(e:Event):Promise<void>{
    const input=e.target as HTMLInputElement
    const list=Array.from(input.files??[])
    warnings.value=[]
    let updated=0
    for(const file of list){
        if(!active)return
        const path=file.webkitRelativePath||file.name
        if(path.split('/').some(s=>s.startsWith('.')||['node_modules','target','dist','vendor'].includes(s)))continue
        try{await upload_document(file,path);updated++}
        catch(error){warnings.value.push(path+' · '+(error instanceof Error?error.message:'Could not index'))}
        status.value=updated+' of '+list.length+' files indexed'
    }
    input.value=''
    await refresh()
    emit('changed')
}
/** Stop before unmounting so a closed page cannot initiate more uploads. */
function stop():void{controller?.abort();clearTimeout(timer);watching.value=false;status.value=''}
/** Avoid concurrent scans when the server takes longer than the watch interval. */
async function toggle():Promise<void>{
    if(watching.value){stop();return}
    const scan=await choose_folder()
    if(!active)return
    controller=new AbortController()
    watching.value=true
    const signal=controller.signal
    async function update():Promise<void>{
        try{
            const r=await scan(signal)
            if(signal.aborted)return
            status.value='Watching '+r.total+' files · '+r.updated.length+' changes in the last scan'
            warnings.value=[...r.failed,...r.removed.map(path=>path+' disappeared. Its previous version stays indexed until removed.')]
            if(r.updated.length){await refresh();emit('changed')}
            if(!signal.aborted)timer=window.setTimeout(()=>void update(),30000)
        }catch(e){if(!signal.aborted){stop();notify(e)}}
    }
    await update()
}
/** Deletion includes the stored history and does not change the local file. */
async function remove(id:string):Promise<void>{
    if(!confirm('Remove all indexed versions of this file? Stop any folder watch first to prevent reimport.'))return
    stop()
    await api.unindex(id)
    await refresh()
    emit('changed')
}
onMounted(refresh)
onBeforeUnmount(()=>{active=false;stop()})
</script>
<style scoped>
aside{min-width:0}article{padding:10px 0;border-bottom:1px solid var(--line)}a{overflow-wrap:anywhere}input{width:100%}pre{max-height:200px;overflow:auto}
</style>
