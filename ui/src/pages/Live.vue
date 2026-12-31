<template>
<main class="page">
    <div class="between"><div><small>{{guest?'Shared terminal':'My broadcast'}}</small><h1>{{room?.title||'Live session'}}</h1></div>
        <div class="row"><strong :class="ended?'muted':'good'">{{status}}</strong><time>{{clock(at,true)}}</time></div>
    </div>
    <div v-if="!guest&&!ended" class="row controls">
        <Button label="Create a replacement invitation" @click="invite(false)"/><Button class="danger" label="Revoke link" @click="invite(true)"/>
        <InputText v-if="link" v-model="link" readonly class="fill" aria-label="Invitation link" @focus="($event.target as HTMLInputElement).select()"/>
    </div>
    <div v-if="room" class="split">
        <div class="stack">
            <Playback :frames="frames" :width="room.width" :height="room.height" :at="at"/>
            <p class="muted">Watch and discuss the recording. Only the operator can type in the terminal.</p>
            <RouterLink v-if="!guest&&ended" :to="'/sessions/'+route.params.id">Open recording</RouterLink>
        </div>
        <aside class="sheet stack">
            <h2>Conversation</h2>
            <div class="messages stack" role="log">
                <p v-for="(m,i) in room.messages" :key="i"><small>{{m.name}} · {{clock(m.at)}}</small><br><span>{{m.text}}</span></p>
                <small v-if="!room.messages.length">Ask a question or mark the current moment.</small>
            </div>
            <form v-if="!ended" class="stack" @submit.prevent="send(false)">
                <label v-if="guest">Name<InputText v-model="name" maxlength="36"/></label>
                <label>Message<InputText v-model="message" maxlength="1500"/></label>
                <div class="actions"><Button type="submit" class="primary" label="Send" :disabled="!message.trim()"/><Button type="button" label="Mark here" @click="send(true)"/></div>
            </form>
        </aside>
    </div>
    <p v-else class="center">{{status}}</p>
</main>
</template>
<script setup lang="ts">
import {computed,ref,onMounted,onUnmounted} from 'vue'
import {useRoute} from 'vue-router'
import Button from 'primevue/button'
import InputText from 'primevue/inputtext'
import Playback from '../components/Playback.vue'
import {api,ServiceError} from '../services/api'
import {clock,type Frame,type Room} from '../../../shared-types/records'
const route=useRoute(),guest=!!route.params.key,path=route.path
const room=ref<Room>(),frames=ref<Frame[]>([]),ended=ref(false),name=ref(''),message=ref(''),link=ref(''),status=ref('Connecting…')
const at=computed(()=>frames.value.at(-1)?.[0]??0)
let active=true,timer=0
async function read(){
    if(!active)return
    try{
        const r=await api.room(path,room.value?.offset??0)
        if(!active)return
        for(const f of r.frames)frames.value.push(f)
        room.value=r;ended.value=r.ended;status.value=r.ended?'Recording ended':'Live'
    }catch(e){
        if(e instanceof ServiceError&&[401,403,404,410].includes(e.status)){room.value=undefined;frames.value=[];status.value=e.message;ended.value=true}
        else status.value='Reconnecting…'
    }
    if(!ended.value&&active)timer=window.setTimeout(read,700)
}
async function send(mark:boolean){await api.message(path,name.value,(mark?'Mark: ':'')+message.value,at.value);message.value=''}
async function invite(revoke:boolean){link.value=(await api.link(String(route.params.id),revoke)).url}
onMounted(read)
onUnmounted(()=>{active=false;clearTimeout(timer)})
</script>
<style scoped>.controls{margin:0 0 24px}.messages{overflow:auto;max-height:44vh;flex:1}</style>
