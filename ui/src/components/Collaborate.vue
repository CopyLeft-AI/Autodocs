<template>
 <details>
    <summary>Review together</summary>
    <div class="stack">
        <small>Share this recording with a collaborator first. Editors can move the group’s playhead. Your own controls still work.</small>
        <label><input type="checkbox" v-model="follow">Follow the shared playhead</label>
        <p v-if="last">{{last.author}} · {{clock(last.at,true)}} · {{last.play?'Play':'Pause'}}<br>{{last.note}}</p>
        <template v-if="session.access!=='viewer'">
            <InputText placeholder="What should they look at?" aria-label="Message to reviewers" v-model="message" maxlength="512"/>
            <div class="actions">
                <Button label="Play together" @click="point(true)"/>
                <Button label="Pause here" @click="point(false)"/>
            </div>
        </template>
    </div>
 </details>
</template>
<script setup lang="ts">
// External
import {ref,onUnmounted,watch} from 'vue'
import InputText from 'primevue/inputtext'
import Button from 'primevue/button'
// Ours
import {api} from '../services/api'
import {notify} from '../services/status'
import type {Pointer} from '../../../shared-types/collaboration'
import {clock,type Session} from '../../../shared-types/records'
const props=defineProps<{session:Session;at:number}>()
const emit=defineEmits<{sync:[at:number,play:boolean]}>()
const follow=ref(false),message=ref(''),last=ref<Pointer>()
let timer=0,request=0
/** An invitation to follow is optional. Poll only while enabled and stop on lost access. */
async function update(serial:number):Promise<void>{
    try{
        const pointer=await api.pointer(props.session)
        if(request!==serial)return
        if(pointer&&pointer.serial!==(last.value?.serial??0)){
            last.value=pointer
            const elapsed=pointer.play?Math.max(0,Date.now()-pointer.updated)/1000:0
            const position=Math.min(props.session.duration,pointer.at+elapsed)
            emit('sync',position,pointer.play&&position<props.session.duration)
        }
        timer=window.setTimeout(()=>void update(serial),850)
    }catch(error){follow.value=false;notify(error)}
}
/** Broadcast an explicit action. Normal local seeks remain local. */
async function point(play:boolean):Promise<void>{
    const pointer=await api.point(props.session,props.at,play,message.value)
    message.value=''
    last.value=pointer
    emit('sync',pointer.at,pointer.play)
}
watch(follow,active=>{clearTimeout(timer);request++;if(active)void update(request)})
onUnmounted(()=>{request++;clearTimeout(timer)})
</script>
