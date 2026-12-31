<template>
<Dialog v-model:visible="show" header="Share recording" modal :draggable="false" :closable="true">
 <div class="stack">
    <ShareExcerpt :session="session" :a="a" :b="b"/>
    <h3>Workspace access</h3>
    <p>Members can read the entire working copy, notes and interview answers. Original downloads, private audio and analysis traces stay separate.</p>
    <form class="stack" @submit.prevent="grant(email,role)">
        <div v-if="groups.available.length" class="tabs">
            <Button type="button" label="Person" :class="{active:!groupMode}" @click="groupMode=false"/>
            <Button type="button" label="Group" :class="{active:groupMode}" @click="groupMode=true"/>
        </div>
        <label v-if="groupMode">Share with the whole group
            <select v-model="team" required><option v-for="name in groups.available" :key="name">{{name}}</option></select>
        </label>
        <label v-else>Member email<InputText required type="email" v-model="email"/></label>
        <div class="grid">
            <label>Permission<select v-model="role"><option value="viewer">Read only</option><option value="editor">Can annotate</option></select></label>
            <label>Days until expiry (0 for none)<input type="number" v-model.number="days" min="0" max="365"></label>
        </div>
        <Button type="submit" class="primary" label="Grant access"/>
    </form>
    <div v-for="share of shares" :key="share.id" class="between"><span>{{share.name}} · {{share.role}}</span><Button label="Revoke" @click="grant(share.email,'remove')"/></div>
    <div v-for="share in groups.granted" :key="share.team" class="between"><span>Group · {{share.team}} · {{share.role}}</span><Button label="Revoke" @click="shareGroup(share.team,'remove')"/></div>
    <small v-if="groups.granted.length">Membership changes apply immediately. A member can keep access through another group or a personal grant.</small>
    <div class="between"><Button label="Copy restricted link" @click="copy"/><Button label="Close" @click="show=false"/></div>
 </div>
</Dialog>
</template>
<script setup lang="ts">
import {ref,watch} from 'vue'
import Button from 'primevue/button'
import Dialog from 'primevue/dialog'
import InputText from 'primevue/inputtext'
import ShareExcerpt from './ShareExcerpt.vue'
import type {Session} from '../../../shared-types/records'
import {api,type Share} from '../services/api'
import {notify} from '../services/status'
const props=defineProps<{session:Session;at:number;a:number;b:number}>(),show=defineModel<boolean>({required:true})
const shares=ref<Share[]>([]),days=ref(0),email=ref(''),role=ref('viewer')
const team=ref(''),groupMode=ref(false)
const groups=ref<Awaited<ReturnType<typeof api.accessGroups>>>({available:[],granted:[]})
async function load(){[shares.value,groups.value]=await Promise.all([api.shares(props.session),api.accessGroups(props.session)])}
watch(show,open=>{if(open)return load()})
async function shareGroup(value:string,r:string):Promise<void>{await api.groupShare(props.session,value,r,days.value);await load()}
async function grant(value:string,r:string){
    if(groupMode.value&&r!=='remove')return shareGroup(team.value,r)
    await api.share(props.session,value,r,days.value);email.value='';await load()
}
async function copy(){await navigator.clipboard.writeText(location.origin+'/sessions/'+props.session.id+'?at='+props.at);notify('Link copied')}
</script>
