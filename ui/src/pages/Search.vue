<template>
<main class="page stack">
 <template v-if="document">
    <RouterLink to="/search">Back to search</RouterLink>
    <h1>{{document.path}}</h1><small>Revision {{document.revision}} · {{document.created}}</small>
    <pre v-for="(chunk,i) of sections(document.body)" :key="i" :id="'section-'+i" :class="{marked:route.hash==='#section-'+i}">{{chunk}}</pre>
 </template>
 <template v-else>
 <h1>Find a fix</h1>
 <form role="search" class="stack" @submit.prevent="find">
    <div class="row"><InputText class="fill" v-model="query" placeholder="Paste an error or ask how you fixed it" aria-label="Query"/><Button class="primary" type="submit" :loading="busy" label="Find evidence"/></div>
    <div class="actions">
      <select v-model="mode" aria-label="Search mode" @change="find"><option value="search">Search</option><option value="ask">Ask</option><option value="hint">Previous fixes</option></select>
      <select v-model="session" aria-label="Search scope" @change="find"><option value="">All accessible sources</option><option v-for="s of ws.items" :key="s.id" :value="s.id">{{s.title}}</option></select>
      <select v-model="kind" aria-label="Result type" @change="find"><option value="">All types</option><option v-for="k of kinds" :key="k">{{k}}</option></select>
      <label><input type="checkbox" v-model="semantic" :disabled="mode==='hint'" @change="find">Local similarity search</label>
    </div>
    <details>
      <summary>Filter by file, project, date or command</summary>
      <div class="criteria">
        <label v-for="field in fields" :key="field.name">{{field.label}}<input :type="field.type" v-model="filters[field.name]" :placeholder="field.hint"/></label>
        <Button type="submit" label="Apply filters"/><Button type="button" label="Clear" @click="clear"/>
      </div>
    </details>
 </form>
 <small v-if="result.unavailable" role="status">{{result.unavailable}}</small>
 <div class="split">
    <section class="stack">
        <div v-if="result.answer" class="sheet stack"><h3>{{result.source==='local model'?'Local answer with references':'From your records'}}</h3><pre>{{result.answer}}</pre></div>
        <p v-if="!busy&&!result.hits.length" class="muted">No matching evidence. Search another phrase or broaden the source selection.</p>
        <article class="hit stack tight" v-for="(hit,i) in result.hits" :key="i">
          <div class="between"><RouterLink :to="hit.url"><strong>[{{i+1}}] {{hit.title}}</strong></RouterLink><small>{{hit.kind}} <time v-if="hit.sessionId">{{clock(hit.at)}}</time></small></div>
          <small v-if="hit.kind==='repair'" :class="{good:hit.verified}">{{hit.verified?'A reviewer confirmed this fix':'The check succeeded later. The reason is unconfirmed.'}}</small>
          <div class="row"><small>{{[hit.heading,hit.project,hit.environment,hit.tool,hit.created?.slice(0,10)].filter(Boolean).join(' · ')}}</small>
            <button type="button" v-if="hit.path" class="link" @click="history(hit.path)">Track {{hit.path}}</button>
          </div>
          <pre>{{hit.text}}</pre>
        </article>
    </section>
    <ReferenceFiles @changed="find"/>
 </div>
 </template>
</main>
</template>
<script setup lang="ts">
import {nextTick,onMounted,ref,reactive} from 'vue'
import {useRoute} from 'vue-router'
import Button from 'primevue/button'
import InputText from 'primevue/inputtext'
import ReferenceFiles from '../components/ReferenceFiles.vue'
import {sections} from '../../../shared-types/search'
import {clock,type Answer} from '../../../shared-types/records'
import {api,type Document} from '../services/api'
import {useWorkspace} from '../stores/workspace'
const route=useRoute(),ws=useWorkspace(),document=ref<Document>()
const query=ref(String(route.query.q||'')),session=ref(String(route.query.session||'')),kind=ref(''),mode=ref('search'),busy=ref(false)
const result=ref<Answer>({answer:'',hits:[]}),kinds=['session','command','file','mistake','repair','note','interview','document','guide']
const filters=reactive<Record<string,string>>(route.query.path?{path:String(route.query.path)}:{})
const semantic=ref(false)
const fields=[
    {name:'project',label:'Project',hint:'Exact name',type:'text'},
    {name:'path',label:'Path begins with',hint:'Folder or file name',type:'text'},
    {name:'format',label:'File type',hint:'md, txt, csv…',type:'text'},
    {name:'source',label:'Source',hint:'Asciinema',type:'text'},
    {name:'tool',label:'Tool',hint:'nginx',type:'text'},
    {name:'tag',label:'Tag',hint:'Collection',type:'text'},
    {name:'since',label:'From',type:'date'},
    {name:'until',label:'Through',type:'date'}
]
let sequence=0
/** Open the file's history across recordings. */
async function history(path:string):Promise<void>{
    filters.path=path;query.value='';session.value='';mode.value='search';kind.value=''
    await find()
}
/** Remove additional filters but keep the original query. */
async function clear():Promise<void>{for(const k of Object.keys(filters))delete filters[k];kind.value='';session.value='';await find()}
async function find(){
    const token=++sequence
    busy.value=true
    try{const response=await api.search({...filters,semantic:String(semantic.value),q:query.value,mode:mode.value,session:session.value,kind:kind.value});if(sequence===token)result.value=response}
    finally{if(token===sequence)busy.value=false}
}
onMounted(async()=>{
    if(!route.params.id){await find();return}
    document.value=await api.document(String(route.params.id))
    await nextTick();window.document.getElementById(route.hash.slice(1))?.scrollIntoView()
})
</script>
<style scoped>
.criteria{display:grid;grid-template-columns:repeat(auto-fit,minmax(168px,1fr));gap:12px;padding:12px 0}
.criteria input{min-width:0;width:100%}
.hit{padding:16px 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}.marked{background:var(--select);padding:16px}select{max-width:95vw}</style>
