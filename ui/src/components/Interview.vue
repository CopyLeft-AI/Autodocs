<template>
<section class="stack">
 <div class="between"><h3>Interview</h3><small>{{session.questions.filter(q=>q.answer).length}} of {{session.questions.length}} answered</small></div>
 <Collaborate :session="session" :at="at" @sync="(t,play)=>emit('sync',t,play)"/>
 <div class="actions">
    <button v-for="mode of modes" :key="mode" :class="{active:mode===filter}" @click="filter=mode">{{mode}}</button>
 </div>
 <article v-for="q of visible" :key="q.id" class="stack tight">
    <button class="link" @click="emit('seek',q.at)">Watch at {{clock(q.at)}}</button>
    <strong>{{q.text}}</strong>
    <pre v-if="excerpt(q)" class="sheet">{{excerpt(q)}}</pre>
    <p v-if="q.answer">{{q.by}} · {{q.answer}}</p><small v-else-if="q.deferred">Ask later</small>
    <template v-if="editable">
        <button v-for="(answer,i) in q.options" :key="i" :class="{active:q.answer===answer}" @click="save(q,answer)"><b>{{String.fromCharCode(i+65)}}</b> {{answer}}</button>
        <form class="stack tight" @submit.prevent="save(q,answers[q.id]||'')">
            <label>Your own answer<textarea rows="2" v-model="answers[q.id]" placeholder="Explain the decision in your own words"></textarea></label>
            <div class="actions">
                <Button type="submit" label="Save answer" class="primary" :disabled="!answers[q.id]?.trim()"/>
                <Button v-if="!q.answer" label="Ask later" type="button" @click="save(q,'',true)"/>
                <Button type="button" label="Unsure" @click="save(q,'I don’t know')"/>
            </div>
        </form>
        <Button v-if="session.access==='owner'&&!q.answer" type="button" label="Record an answer" @click="voice(q)"/>
        <details v-if="session.access==='owner'&&!q.answer">
            <summary>Ask someone by link</summary>
            <div class="stack">
                <small>Anyone with this link can answer once within two days. Creating another link cancels the previous one.</small>
                <label><input v-model="excerpts[q.id]" type="checkbox">Include the command and up to 600 characters from this step</label>
                <div class="actions"><Button label="Create link" @click="invite(q)"/><Button label="Revoke" @click="invite(q,true)"/></div>
                <input v-if="links[q.id]" :value="links[q.id]" readonly aria-label="Question link" @focus="($event.target as HTMLInputElement).select()">
            </div>
        </details>
    </template>
    <hr>
 </article>
 <form v-if="editable" @submit.prevent="add" class="stack tight">
    <label>Ask at {{clock(at)}}<textarea required v-model="question"></textarea></label>
    <label>Possible answers, one per line<textarea v-model="options"></textarea></label>
    <Button label="Add question" type="submit"/>
 </form>
 <details ref="audio_panel" v-if="session.access==='owner'"><summary>Private interview audio</summary>
   <div class="stack">
     <p v-if="answering">Follow-up for {{answering.text}}</p>
     <button v-if="answering&&!recording" class="link" @click="answering=undefined">Record a separate interview instead</button>
     <small>Get permission from each speaker. Audio stays private to this owner unless exported in a submission.</small>
     <label><input v-model="consent" type="checkbox">I have permission to record this speaker</label>
     <Button :disabled="!consent&&!recording" :label="recording?'Stop and save':'Record this speaker'" @click="toggle"/>
     <label>Upload a separate track<input type="file" accept="audio/ogg,audio/webm" :disabled="!consent" @change="pick"></label>
     <div v-for="c of clips" :key="c.id" class="stack tight">
        <audio controls :src="'/api/sessions/'+session.id+'/audio/'+c.id"></audio>
        <label>Speaker<input v-model="c.speaker" maxlength="100" placeholder="Name or pseudonym"></label>
        <label>Conversation<select v-model="c.role"><option value="interview">Interview</option><option value="followup">Follow-up</option></select></label>
        <label>Timestamped transcript<textarea v-model="c.caption" placeholder="[00:00] First spoken sentence"></textarea></label>
        <small>Times refer to the audio track. Edit the local transcription before saving.</small>
        <div class="actions">
            <Button label="Transcribe locally" :loading="processing===c.id" @click="transcribe(c)"/>
            <Button label="Save transcript" @click="caption(c)"/>
            <Button class="danger" label="Delete audio" @click="remove(c.id)"/>
        </div>
        <label v-if="c.role==='followup'">Link to the question
            <select :value="session.questions.find(q=>q.clip===c.id)?.id??''" @change="attach(c,($event.target as HTMLSelectElement).value)">
                <option disabled value="">Choose question</option>
                <option v-for="q of session.questions" :key="q.id" :value="q.id">{{q.text}}</option>
            </select>
        </label>
     </div>
   </div>
 </details>
</section>
</template>
<script setup lang="ts">
import {onMounted,onBeforeUnmount,ref,computed} from 'vue'
import Button from 'primevue/button'
import {clock,type Question,type Session} from '../../../shared-types/records'
import {api} from '../services/api'
import {notify} from '../services/status'
import type {AudioInfo} from '../../../shared-types/collaboration'
import Collaborate from './Collaborate.vue'
const props=defineProps<{session:Session;at:number}>(),emit=defineEmits<{seek:[t:number];reload:[];sync:[t:number,play:boolean]}>()
const modes=['Quick pass','All','Deferred','Answered']
const filter=ref('Quick pass'),processing=ref('')
const links=ref<Record<string,string>>({}),excerpts=ref<Record<string,boolean>>({})
const visible=computed(()=>{
    const list=props.session.questions
    if(filter.value==='Quick pass')return list.filter(q=>!q.answer&&!q.deferred).slice(0,5)
    if(filter.value==='Deferred')return list.filter(q=>q.deferred)
    if(filter.value==='Answered')return list.filter(q=>q.answer)
    return list
})
const editable=computed(()=>props.session.access!=='viewer')
const answers=ref<Record<string,string>>({}),options=ref(''),question=ref(''),consent=ref(false),recording=ref(false)
const clips=ref<Awaited<ReturnType<typeof api.audio>>>([])
const audio_panel=ref<HTMLDetailsElement>(),answering=ref<Question>()
/** Highlight evidence for an interview without inferring an answer. */
function excerpt(q:Question):string{
    const step=props.session.steps.find(t=>t.start<=q.at&&t.end>=q.at)
    if(!step||step.output==='[PRIVATE]')return ''
    return [step.command,step.diff||step.output].filter(Boolean).join('\n').slice(0,320)
}
/** Selecting a question never turns on the microphone automatically. */
function voice(q:Question):void{
    if(!audio_panel.value||recording.value)return
    answering.value=q;consent.value=false
    audio_panel.value.open=true
    audio_panel.value.scrollIntoView({block:'start'})
}
let recorder:MediaRecorder|undefined
async function refresh(){if(props.session.access==='owner')clips.value=await api.audio(props.session)}
onMounted(refresh)
async function save(q:Question,answer:string,deferred=false){await api.ask(props.session,{id:q.id,answer,deferred});delete answers.value[q.id];emit('reload')}
async function add(){await api.ask(props.session,{text:question.value,at:props.at,options:options.value.split('\n').map(s=>s.trim()).filter(Boolean)});question.value=options.value='';emit('reload')}
async function send(file:Blob){
    const target=answering.value
    const {id}=await api.uploadAudio(props.session,file)
    if(target){
        await api.caption(props.session,{id,caption:'',speaker:'',mime:file.type,role:'followup'})
        await api.ask(props.session,{id:target.id,clip:id})
        answering.value=undefined
        emit('reload')
    }
    await refresh()
}
async function pick(e:Event){const f=(e.target as HTMLInputElement).files?.[0];if(f&&consent.value)await send(f)}
/** Share one question without giving access to the parent recording. */
async function invite(q:Question,revoke=false):Promise<void>{
 const answer=await api.invite(props.session,q.id,!!excerpts.value[q.id],revoke)
 links.value[q.id]=answer.url
 if(revoke)notify('Link revoked')
}
/** Save track metadata together with the reviewed transcript. */
async function caption(c:AudioInfo):Promise<void>{await api.caption(props.session,c);notify('Transcript saved')}
/** Keep a draft until the owner checks the result against the speaker. */
async function transcribe(c:AudioInfo):Promise<void>{
 if(c.caption&&!confirm('Replace the transcript in this editor with a new transcription?'))return
 processing.value=c.id
 try{c.caption=(await api.transcribe(props.session,c.id)).caption}
 finally{processing.value=''}
}
/** Link the audio separately from the answer text. */
async function attach(c:AudioInfo,id:string):Promise<void>{
 await caption(c)
 await api.ask(props.session,{id,clip:c.id})
 emit('reload')
}
async function remove(id:string){if(confirm('Delete this speaker track and transcript?')){await api.deleteAudio(props.session,id);await refresh();emit('reload')}}
async function toggle(){
 if(recording.value){recorder?.stop();return}
 const mime=['audio/webm','audio/ogg'].find(v=>MediaRecorder.isTypeSupported(v))
 if(!mime)throw new Error('Upload a WebM or Ogg recording instead')
 const stream=await navigator.mediaDevices.getUserMedia({audio:true})
 const chunks:Blob[]=[]
 recorder=new MediaRecorder(stream,{mimeType:mime})
 recorder.ondataavailable=e=>chunks.push(e.data)
 recorder.onstop=()=>{stream.getTracks().forEach(t=>t.stop());recording.value=false;void send(new Blob(chunks,{type:mime})).catch(notify)}
 recorder.start();recording.value=true
}
onBeforeUnmount(()=>{if(recorder?.state==='recording')recorder.stop()})
</script>
<style scoped>article button{justify-content:start}article button b{color:var(--action)}audio{width:100%}</style>
