<template>
<main class="page stack">
 <div class="between"><h1>Settings</h1><a href="/api/docs">Interactive API documentation</a></div>
 <div class="tabs"><button v-for="name in tabs" :key="name" :class="{active:tab===name}" @click="tab=name">{{name}}</button></div>
 <section v-if="tab==='Account'" class="split">
    <form class="stack" @submit.prevent="profile">
        <h2>Profile</h2>
        <label>Display name<InputText v-model="name" required/></label>
        <label>Email<InputText v-model="email" type="email" required/></label>
        <label>New password<input v-model="password" type="password" autocomplete="new-password" minlength="10"></label>
        <label>Current password for email or password changes<input v-model="current" type="password" autocomplete="current-password"></label>
        <div class="actions"><Button label="Save profile" class="primary" type="submit"/><Button label="Sign out" type="button" @click="logout"/></div>
    </form>
    <aside class="sheet stack">
        <h3>Appearance</h3>
        <label>Color scheme<select v-model="theme" @change="appearance"><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
        <h3>Access</h3>
        <p>{{ws.user?.admin?'Administrator':ws.user?.configure?'Model settings editor':'Member'}}</p>
        <Devices/>
        <section v-if="score" class="stack tight">
            <h3>Annotation game</h3>
            <strong>{{score.points}} points · {{score.rank.name}}</strong>
            <progress aria-label="Progress to next rank" :value="score.rank.progress" max="1"></progress>
            <small v-if="score.rank.next">{{score.rank.missing}} points to {{score.rank.next}}</small>
            <small>{{score.today}} points in the last 24 hours · {{score.answers}} answers</small>
            <small>{{score.shaped}} events created, split or joined · {{score.corrected}} corrections</small>
        </section>
    </aside>
 </section>
 <section v-if="tab==='Analysis'&&config" class="stack" @input="schedule" @change="change">
    <div class="between"><h2>How recordings are interpreted</h2><strong role="status">{{ws.user?.configure?status:'Read only'}}</strong></div>
    <p>Each model uses its previous answers in order. Separate recordings can run in parallel. Descriptions begin as soon as the first event closes.</p>
    <div class="grid">
        <ModelSettings :saved="status==='Saved'" @save="save" title="Model 0 · Event boundaries" v-model="config.boundaries" :disabled="!ws.user?.configure"/>
        <ModelSettings :saved="status==='Saved'" @save="save" title="Model 1 · Descriptions" v-model="config.annotate" :disabled="!ws.user?.configure"/>
    </div>
    <div class="between">
        <h3>Additional providers</h3>
        <div class="actions" v-if="ws.user?.configure">
            <Button label="Add boundary provider" @click="add_profile('boundaries')"/>
            <Button label="Add description provider" @click="add_profile('annotate')"/>
        </div>
    </div>
    <small>Save a separate endpoint, key and context size for each model you want to choose when starting analysis.</small>
    <div class="grid" v-if="config.profiles?.length">
        <details class="sheet" v-for="p of config.profiles" :key="p.id">
            <summary>{{p.name}} · {{p.model.provider}}</summary>
            <div class="stack">
                <label>Name for the analysis dialog<InputText v-model="p.name" :disabled="!ws.user?.configure" maxlength="80"/></label>
                <ModelSettings :profile="p.id" :saved="status==='Saved'" @save="save" :title="p.stage==='boundaries'?'Model 0 · Event boundaries':'Model 1 · Descriptions'" v-model="p.model" :disabled="!ws.user?.configure"/>
                <div v-if="ws.user?.configure" class="actions">
                    <Button v-if="!['legacy','rules'].includes(p.model.provider)" label="Try with the example pwd command" @click="tryModel(p.stage,p.id)" :disabled="status!=='Saved'"/>
                    <Button class="danger" label="Remove provider" @click="remove_profile(p)"/>
                </div>
            </div>
        </details>
    </div>
    <fieldset class="grid" :disabled="!ws.user?.configure">
        <label>Parallel recordings<input type="number" min="1" max="32" v-model.number="config.concurrency"></label>
        <label>Parallel local requests<input type="number" min="1" max="32" v-model.number="config.localRequests"></label>
        <label>Parallel remote requests<input type="number" min="1" max="64" v-model.number="config.requests"></label>
        <label>Retries after an interruption<input type="number" min="0" max="12" v-model.number="config.maxRetries"></label>
        <label>How models read recordings<select v-model="config.promptStyle"><option value="trained">Sliding windows</option><option value="conversation">Conversation · events, goals and outcomes</option></select></label>
        <label><input type="checkbox" v-model="config.sharedPrefix">Shared terminal instructions</label>
        <label><input type="checkbox" v-model="config.keepTraces">Keep prompts and responses for inspection</label>
        <label v-if="config.keepTraces">Remove traces after hours<input type="number" min="1" max="720" v-model.number="config.traceHours"></label>
        <label>Default words per explanation<input type="number" min="5" max="500" v-model.number="config.summaryWordLimit"></label>
        <label><input type="checkbox" v-model="config.allowOriginal">Allow owners to retain original files</label>
        <label><input type="checkbox" v-model="config.allowCloud">Allow remote processing with per-recording consent</label>
        <label v-if="ws.user?.configure">Always mask these terms, one per line<textarea v-model="terms"></textarea></label>
    </fieldset>
    <div v-if="ws.user?.configure" class="stack">
        <div class="actions">
            <Button label="Save configuration" @click="save"/>
            <Button label="Restore previous settings" @click="restore"/>
        </div>
        <small>Test a saved endpoint with the example command “pwd”. A remote provider may bill for this request. No recording is sent.</small>
        <div class="actions">
            <Button label="Try boundaries" :disabled="status!=='Saved'||['rules','legacy'].includes(config.boundaries.provider)" @click="tryModel('boundaries')"/>
            <Button label="Try descriptions" :disabled="status!=='Saved'||['rules','legacy'].includes(config.annotate.provider)" @click="tryModel('annotate')"/>
        </div>
        <pre v-if="sample">{{sample}}</pre>
    </div>
 </section>
 <SignInSettings v-if="tab==='Single sign-on'&&ws.user?.admin"/>
 <section v-if="tab==='People'&&directory" class="stack">
    <h2>People</h2>
    <article v-for="p in directory.users" :key="p.id" class="between sheet">
        <span>{{p.name}} · {{p.email}}</span>
        <div class="row"><label><input type="checkbox" v-model="p.admin" @change="set(p)">Administrator</label>
        <label><input type="checkbox" v-model="p.configure" @change="set(p)">Edit settings</label></div>
    </article>
    <div class="between"><h2>Groups</h2><Button v-if="directory.ldap" label="Sync directory" @click="sync"/></div>
    <article v-for="t of directory.teams" :key="t.name" class="between"><span>{{t.name}} · {{t.members.length}} people</span>
      <div class="actions"><Button label="Edit" @click="select(t)"/><Button class="danger" label="Remove" @click="remove(t)"/></div>
    </article>
    <form @submit.prevent="group" class="sheet stack">
        <h3>{{team.name||'New group'}}</h3>
        <label>Group name<InputText required v-model="team.name"/></label>
        <div class="row"><label><input type="checkbox" v-model="team.admin">Administrator</label><label><input type="checkbox" v-model="team.configure">Edit settings</label></div>
        <label>Directory group name (optional)<InputText v-model="team.remote" placeholder="Full LDAP distinguished name"/></label>
        <p v-if="team.remote">Directory membership requires verified identity-provider accounts. Synchronization replaces manual membership.</p>
        <div v-else class="grid"><label v-for="p of directory.users" :key="p.id"><input type="checkbox" v-model="team.members" :value="p.id">{{p.name}}</label></div>
        <div class="actions"><Button class="primary" type="submit" label="Save group"/><Button type="button" label="Clear" @click="team=empty()"/></div>
    </form>
 </section>
</main>
</template>
<script setup lang="ts">
import {ref,onMounted,onUnmounted,computed} from 'vue'
import {useRoute,useRouter} from 'vue-router'
import {valid_endpoint} from '../../../shared-types/endpoints'
import Button from 'primevue/button'
import InputText from 'primevue/inputtext'
import {api,type Directory,type Team} from '../services/api'
import {useWorkspace} from '../stores/workspace'
import {notify} from '../services/status'
import {setTheme,getTheme} from '../services/theme'
import type {Person} from '../../../shared-types/records'
import type {Settings,Stage,ModelProfile,Model} from '../../../shared-types/models'
import ModelSettings from '../components/ModelSettings.vue'
import SignInSettings from '../components/SignInSettings.vue'
import Devices from '../components/Devices.vue'
const router=useRouter(),ws=useWorkspace(),tabs=computed(()=>ws.user?.admin?['Account','Analysis','People','Single sign-on']:['Account','Analysis'])
const name=ref(ws.user!.name),email=ref(ws.user!.email),password=ref(''),current=ref(''),theme=ref('system')
const route=useRoute()
const tab=computed({
    get:()=>tabs.value.find(name=>name.toLowerCase()===route.query.tab)??'Account',
    set:(value:string)=>{void router.replace({query:{...route.query,tab:value.toLowerCase()}})}
})
const directory=ref<Directory>(),config=ref<Settings>(),terms=ref(''),status=ref('Saved')
const empty=():Team=>({name:'',members:[],admin:false,configure:false,remote:''})
const team=ref<Team>(empty())
const sample=ref('')
/** Only explicit operator requests can contact a saved endpoint. */
async function tryModel(stage:string,profile?:string):Promise<void>{
    const result=await api.sample(stage,profile)
    sample.value=result.model+' · '+result.answer
}
/** A new endpoint starts without the original provider's credentials. */
function add_profile(stage:Stage):void{
    if(!config.value)return
    const list=config.value.profiles??=[]
    const model:Model=JSON.parse(JSON.stringify(config.value[stage]))
    delete model.key
    if(model.ssh){delete model.ssh.secret;model.ssh.hasSecret=false}
    model.hasKey=false
    const name=stage==='boundaries'?'Boundaries':'Explanations'
    list.push({id:crypto.randomUUID(),stage,name:name+' '+(list.length+1),model})
    void save()
}
/** Removing a provider prevents its selection for new jobs. */
function remove_profile(profile:ModelProfile):void{
    if(!config.value||!confirm('Remove '+profile.name+'? Jobs still using this provider will stop.'))return
    config.value.profiles=config.value.profiles?.filter(p=>p.id!==profile.id)
    void save()
}
/** Credentials cannot move to another server during rollback. */
async function restore():Promise<void>{
    if(!confirm('Revert the last configuration change? A previous server may need a new key.'))return
    clearTimeout(timer)
    await chain
    config.value=await api.restoreSettings()
    terms.value=config.value.terms.join('\n')
    status.value='Saved'
}
async function refresh(){if(ws.user?.admin)directory.value=await api.directory()}
async function appearance(){await setTheme(theme.value)}
async function logout(){await ws.logout();await router.push('/')}
async function profile(){
 ws.user=await api.profile({name:name.value,email:email.value===ws.user?.email?undefined:email.value,current:current.value,password:password.value||undefined})
 password.value=current.value='';notify('Profile saved')
}
let timer=0,sequence=0,chain=Promise.resolve()
function schedule(){clearTimeout(timer);sample.value='';status.value='Unsaved';timer=window.setTimeout(save,600)}
function change(e:Event){if((e.target as HTMLInputElement).matches('select,input[type="checkbox"]'))void save();else schedule()}
function save(){
    if(!config.value||!ws.user?.configure)return
    clearTimeout(timer)
    const n=++sequence
    sample.value=''
    const models=[config.value.boundaries,config.value.annotate,...(config.value.profiles??[]).map(p=>p.model)]
    if(models.some(m=>m.provider!=='ssh'&&!valid_endpoint(m.url))){
        status.value='Not saved · Check endpoint URL'
        return
    }
    config.value.terms=terms.value.split('\n').filter(Boolean)
    const payload:Settings=JSON.parse(JSON.stringify(config.value))
    status.value='Saving…'
    chain=chain.then(async()=>{
        const updated=await api.configure(payload)
        if(n===sequence&&status.value==='Saving…'){
            function sync(model:Model,next:Model){
                delete model.key
                model.hasKey=next.hasKey
                model.local=next.local
                if(model.ssh){
                    delete model.ssh.secret
                    model.ssh.hasSecret=next.ssh?.hasSecret
                }
            }
            for(const k of ['boundaries','annotate'] as const)sync(config.value![k],updated[k])
            for(const profile of config.value!.profiles??[]){
                const next=updated.profiles?.find(v=>v.id===profile.id)
                if(!next)continue
                sync(profile.model,next.model)
            }
            status.value='Saved'
        }
    }).catch(e=>{if(n===sequence){status.value='Not saved';notify(e)}})
    return chain
}
function select(t:Team){team.value={...t,admin:!!t.admin,configure:!!t.configure,members:[...t.members]}}
async function set(p:Person){try{await api.setUser(p)}finally{await refresh()}}
async function group(){await api.team(team.value);team.value=empty();await refresh()}
async function remove(t:Team){if(confirm('Remove '+t.name+'?')){await api.deleteTeam(t.name);await refresh()}}
async function sync(){const count=(await api.sync()).count;notify('Directory accounts checked: '+count);await refresh()}
const score=ref<import('../../../shared-types/game').GameScore>()
onMounted(()=>{void api.game().then(data=>{score.value=data.score}).catch(notify)})
onMounted(async()=>{theme.value=await getTheme();config.value=await api.settings();terms.value=config.value.terms.join('\n');await refresh()})
onUnmounted(()=>{clearTimeout(timer);if(status.value==='Unsaved')void save()})
</script>
<style scoped>fieldset{min-width:0;padding:16px;border:1px solid var(--line);border-radius:8px}article>span{overflow-wrap:anywhere}</style>
