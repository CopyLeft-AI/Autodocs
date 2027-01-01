<template>
 <details class="sheet" @toggle="opened">
    <summary>Annotation game <span v-if="score">· {{score.points}} points</span></summary>
    <div class="stack tight" v-if="ready">
        <template v-if="turn">
            <button class="link wrap" @click="emit('select',turn.note)">{{clock(turn.note.start)}} · {{turn.note.text}}</button>
            <template v-if="turn.question==='event'">
                <strong>Is this exactly one step?</strong>
                <div class="actions">
                    <button :disabled="busy" @click="answer({answer:'yes'})">Yes</button>
                    <button :disabled="busy||at<=turn.note.start||at>=turn.note.end" @click="answer({answer:'split',atMs:at*1000})">Split at playhead</button>
                    <button v-if="previous" :disabled="busy" @click="answer({answer:'join',previousId:previous.id})">Join previous</button>
                </div>
            </template>
            <div class="actions" v-else-if="turn.question==='mark'">
                <button v-for="m in ['error','repair','neither']" :key="m" :disabled="busy" @click="answer({mark:m==='neither'?null:m})">{{m}}</button>
            </div>
            <form v-else class="stack tight" :key="turn.note.id+turn.question" @submit.prevent="submit">
                <label>{{turn.question==='text'?'What happens?':'Which program speaks?'}}
                    <input name="value" :required="turn.question==='text'" :value="turn.question==='text'?turn.note.text:turn.note.tool">
                </label>
                <button :disabled="busy">Confirm or correct</button>
            </form>
        </template>
        <p v-else>No more unanswered events.</p>
        <button :disabled="busy||a>=b" @click="answer({answer:'create',startMs:a*1000,endMs:b*1000})">Create event from selection</button>
        <small role="status">{{message}}</small>
    </div>
 </details>
</template>
<script setup lang="ts">
import {conversationRecording} from '../../../shared-types/echo'
import {computed,ref} from 'vue'
import {clock,type Note,type Session} from '../../../shared-types/records'
import {api} from '../services/api'
import {notify} from '../services/status'
import type {GameScore} from '../../../shared-types/game'
const props=defineProps<{session:Session;at:number;a:number;b:number;reload:()=>Promise<void>}>()
const emit=defineEmits<{select:[n:Note]}>()
const ready=ref(false),busy=ref(false),message=ref(''),score=ref<GameScore>()
const done=ref(new Set<string>())
const rows=computed(()=>props.session.notes.filter(n=>!n.goal&&n.status!=='rejected'&&n.text!=='[PRIVATE]').sort((x,y)=>x.start-y.start))
const turn=computed(()=>{
 const keys=conversationRecording(props.session.recording).frames.filter(f=>f[1]==='i')
 for(const note of rows.value){
    const typed=keys.some(f=>f[1]==='i'&&f[0]>=note.start&&f[0]<=note.end)
    for(const question of ['event','text',typed?'mark':'program']){
        if(!done.value.has(note.id+':'+question))return {note,question}
    }
 }
})
const previous=computed(()=>{
 const n=turn.value?.note
 return n?rows.value.slice(0,rows.value.indexOf(n)).findLast(r=>r.layer===n.layer&&r.parent===n.parent):undefined
})
async function refresh(){
 const data=await api.gameAnswers(props.session.id)
 done.value=new Set(data.answered.map(r=>r.annotationId+':'+r.question))
 ready.value=true
}
function opened(e:Event){if((e.target as HTMLDetailsElement).open)void refresh().catch(notify)}
function submit(e:Event){
 const value=new FormData(e.target as HTMLFormElement).get('value')
 if(turn.value)void answer({[turn.value.question]:value})
}
async function answer(fields:Record<string,unknown>){
 if(busy.value)return
 busy.value=true
 try{
    const result=await api.answerGame(props.session.id,{expectedVersion:props.session.revision,annotationId:turn.value?.note.id,question:turn.value?.question,...fields})
    score.value=result.score
    message.value='+'+result.points+' points'
    await props.reload()
    await refresh()
 }catch(err){notify(err)}finally{busy.value=false}
}
</script>
