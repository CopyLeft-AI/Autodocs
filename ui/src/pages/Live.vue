<template>
<main class="page">
    <div class="between"><div><small>{{guest?'Shared terminal':'My broadcast'}}</small><h1>{{room?.title||'Live session'}}</h1></div>
        <div class="row"><strong :class="ended?'muted':'good'">{{status}}</strong><time>{{clock(at,true)}}</time></div>
    </div>
    <div v-if="!guest&&!ended" class="row controls">
        <Button label="Create a replacement invitation" @click="invite(false)"/><Button class="danger" label="Revoke link" @click="invite(true)"/>
        <InputText v-if="link" v-model="link" readonly class="fill" aria-label="Invitation link" @focus="($event.target as HTMLInputElement).select()"/>
        <InputText v-if="ssh" v-model="ssh" readonly class="fill" aria-label="SSH command" @focus="($event.target as HTMLInputElement).select()"/>
    </div>
    <div v-if="room" class="stack">
        <div v-if="room.control" class="between">
            <p class="muted">Anyone with this link can run commands with the operator’s shell permissions.</p>
            <Button v-if="guest&&!keyboard" class="primary" label="Enable keyboard and paste" @click="enable"/>
            <Button v-else-if="guest" label="Release keyboard" @click="release"/>
        </div>
        <p v-else-if="guest&&!ended" class="muted">This invitation is view-only.</p>
        <p v-if="inputError" class="notice danger" role="status">{{inputError}}</p>
        <Playback :key="room.rawScreen?'screen':'recording'" ref="terminal" :frames="frames" :width="room.width" :height="room.height"
            :at="at" :interactive="keyboard" :raw-screen="room.rawScreen" line-feed-returns @input="input"/>
        <RouterLink v-if="!guest&&ended" :to="'/sessions/'+route.params.id">Open recording</RouterLink>
    </div>
    <p v-else class="center">{{status}}</p>
</main>
</template>
<script setup lang="ts">
import {nextTick,ref,onMounted,onUnmounted} from 'vue'
import {useRoute} from 'vue-router'
import Button from 'primevue/button'
import InputText from 'primevue/inputtext'
import Playback from '../components/Playback.vue'
import {api,ServiceError} from '../services/api'
import {clock,MAX_LIVE_INPUT_BYTES,type Frame,type Room} from '../../../shared-types/records'
const route=useRoute(),guest=!!route.params.key,path=route.path
const room=ref<Room>(),frames=ref<Frame[]>([]),ended=ref(false),link=ref(''),ssh=ref(''),status=ref('Connecting…')
const keyboard=ref(false),terminal=ref<InstanceType<typeof Playback>>(),inputError=ref(''),at=ref(0)
const queued:{data:string;size:number}[]=[]
const queueLimit=32*1024,encoder=new TextEncoder()
let queuedBytes=0,sending=false
let active=true,timer=0,offset=0,screenAfter=0

async function enable(){
    if(!guest||!room.value?.control)return
    inputError.value='';keyboard.value=true
    await nextTick();terminal.value?.focus()
}
function release(){
    keyboard.value=false;queued.length=0;queuedBytes=0
}
async function send_input(){
    if(sending)return
    sending=true
    try{
        while(active&&keyboard.value&&queued.length){
            const packet=queued.shift()!
            queuedBytes-=packet.size
            await api.terminalInput(path,packet.data)
        }
    }catch(error){
        if(active&&keyboard.value){
            inputError.value=error instanceof ServiceError?error.message:'Terminal input could not be confirmed.'
            release()
        }
    }finally{sending=false}
}
function input(data:string){
    if(!keyboard.value||!data)return
    const bytes=data.length<=queueLimit?encoder.encode(data):undefined
    if(!bytes||queuedBytes+bytes.length>queueLimit){
        inputError.value='Terminal input is too large. Paste a smaller amount.'
        return
    }
    inputError.value=''
    const decoder=new TextDecoder('utf-8',{ignoreBOM:true})
    for(let offset=0;offset<bytes.length;offset+=MAX_LIVE_INPUT_BYTES-3){
        const end=offset+MAX_LIVE_INPUT_BYTES-3
        const text=decoder.decode(bytes.subarray(offset,end),{stream:end<bytes.length})
        if(!text)continue
        const size=encoder.encode(text).length
        queued.push({data:text,size});queuedBytes+=size
    }
    void send_input()
}
async function read(){
    if(!active)return
    try{
        const r=await api.room(path,offset,screenAfter)
        if(!active)return
        const wasRaw=!!room.value?.rawScreen
        room.value={...r,frames:[]};ended.value=r.ended;status.value=r.ended?'Recording ended':'Live'
        if(!r.control)release()
        if(r.rawScreen){
            if(!wasRaw){frames.value=[];offset=0}
            screenAfter=r.screenOffset??screenAfter
            at.value=r.frames.at(-1)?.[0]??at.value
            await nextTick()
            if(!active)return
            await terminal.value?.writeScreen(r.frames,r.screenReset||!wasRaw?{width:r.width,height:r.height}:undefined)
            if(!wasRaw&&keyboard.value)terminal.value?.focus()
        }else{
            screenAfter=0;offset=r.offset
            for(const f of r.frames)frames.value.push(f)
            at.value=frames.value.at(-1)?.[0]??0
        }
    }catch(e){
        if(!active)return
        release()
        if(e instanceof ServiceError&&[401,403,404,410].includes(e.status)){room.value=undefined;frames.value=[];status.value=e.message;ended.value=true}
        else status.value='Reconnecting…'
    }
    if(!ended.value&&active)timer=window.setTimeout(read,room.value?.control?80:700)
}
async function invite(revoke:boolean){
    try{
        const replacement=await api.link(String(route.params.id),revoke)
        link.value=replacement.url;ssh.value=replacement.ssh??'';inputError.value=''
    }catch(error){inputError.value=error instanceof ServiceError?error.message:'The invitation could not be changed.'}
}
onMounted(read)
onUnmounted(()=>{active=false;release();clearTimeout(timer)})
</script>
<style scoped>.controls{margin:0 0 24px}</style>
