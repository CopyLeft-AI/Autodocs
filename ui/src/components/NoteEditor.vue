<template>
<form class="stack" @submit.prevent="commit" @input="schedule" @change="schedule">
    <div class="between"><strong>{{note?.id?'Review annotation':'New annotation'}}</strong><small role="status">{{state||(note.id?'Saved':'')}}</small></div>
    <p v-if="note?.id" class="small"><span :class="note.origin==='human'?'action':'tool'">{{note.origin}} · {{note.author}}</span>
      <span v-if="note.editor"> · edited by {{note.editor}}</span>
      <span v-if="note.model"><br>{{note.boundaryModel}} → {{note.model}}</span>
    </p>
    <label>Explanation<textarea v-model="draft.text" rows="4" placeholder="What changed? Why?" required :readonly="readOnly||saving&&!draft.id"></textarea></label>
    <div v-if="conflict" class="sheet stack">
        <h3>Another edit was saved</h3>
        <div v-if="remote">
            <section v-for="field in changes.conflicts" :key="field">
                <h4>{{field}}</h4>
                <small>When you started</small><p>{{base[field]}}</p>
                <small>Saved by {{remote.editor||remote.author}}</small><p>{{remote[field]}}</p>
                <small>Your edit</small><p>{{draft[field]}}</p>
            </section>
            <p v-if="!changes.conflicts.length">Another field changed. You can apply your edits and keep the other changes.</p>
        </div>
        <p v-else>The annotation was removed or the recording changed.</p>
        <Button type="button" label="Use saved version" @click="use_server"/>
        <Button type="button" :label="remote?'Apply my edited fields':'Save as a new note'" @click="override"/>
    </div>
    <details v-if="draft.id">
        <summary>Field history</summary>
        <div v-for="record of history" :key="record.field" class="row"><strong>{{record.field}}</strong><small>{{record.by}} · {{record.at}}</small></div>
    </details>
    <fieldset class="stack tight" :disabled="readOnly||!!conflict||saving&&!draft.id">
      <div class="grid">
        <label>Start in seconds<input type="number" step="any" min="0" :max="session.duration" v-model.number="draft.start"></label>
        <label>End in seconds<input type="number" step="any" min="0" :max="session.duration" v-model.number="draft.end"></label>
      </div>
      <label>Timeline<select v-model="draft.layer"><option v-for="l in session.layers" :key="l.id" :value="l.id">{{l.name}}</option></select></label>
      <div class="grid">
        <label>Type<select v-model="draft.kind"><option v-for="k of noteKinds" :key="k">{{k}}</option></select></label>
        <label>Result<select v-model="draft.result"><option>success</option><option>failure</option><option>partial</option><option>unknown</option></select></label>
      </div>
      <p v-if="['password','passwordAgain','secret'].includes(draft.kind)" class="bad small">Saving hides this range in playback, exports, search and future analyses. It clears prior job logs and live invitations. A retained original remains available to the owner.</p>
      <details :open="draft.kind==='mistake'">
        <summary>Goal, tool and reasoning</summary>
        <div class="stack tight">
         <label>Parent goal<select v-model="draft.parent"><option value="">Top level</option><option v-for="item in parents" :key="item.id" :value="item.id">{{item.text.slice(0,55)}}</option></select></label>
         <label>Depth<input type="number" v-model.number="draft.depth" min="0"></label>
         <label>Tool<input v-model="draft.tool"></label>
         <label>Subtools, separated by commas<input :value="draft.subtools?.join(', ')" @change="draft.subtools=($event.target as HTMLInputElement).value.split(',').map(t=>t.trim()).filter(Boolean)"></label>
         <label v-if="draft.kind==='mistake'">What went wrong<textarea v-model="draft.mistake"></textarea></label>
         <label>Why<textarea v-model="draft.reason"></textarea></label>
         <label>Consequence<textarea v-model="draft.effect"></textarea></label>
         <label>What worked<textarea v-model="draft.fix"></textarea></label>
        </div>
      </details>
      <details>
          <summary>Linked evidence ({{draft.evidence.length}})</summary>
          <label v-for="item of targets" :key="item.id">
              <input type="checkbox" v-model="draft.evidence" :value="item.id">
              {{clock(item.start,true)}} · {{item.command||item.path||'Terminal output'}}
          </label>
      </details>
      <div class="actions">
         <Button type="submit" class="primary" :disabled="saving||!!conflict" :label="draft.id?'Save':'Add note'"/>
         <Button type="button" v-if="draft.id" label="Delete" class="danger" @click="remove"/>
         <Button type="button" label="Cancel" @click="cancel"/>
      </div>
      <div v-if="draft.id" class="actions">
        <Button type="button" label="Accept" @click="decide('accepted')"/>
        <Button type="button" label="Reject" @click="decide('rejected')"/>
        <Button type="button" label="Later" @click="decide('deferred')"/>
      </div>
    </fieldset>
    <TimelineEdits v-if="draft.id&&!readOnly&&!conflict&&!saving&&(!state||state==='Saved')"
        :session="session" :note="note" :at="at" :a="a" :b="b" @action="emit('action',$event)"/>
    <RouterLink v-if="note?.job" :to="'/jobs/'+note.job+'?note='+note.id">Inspect model request</RouterLink>
</form>
</template>
<script setup lang="ts">
import {computed,onBeforeUnmount,reactive,ref} from 'vue'
import Button from 'primevue/button'
import {clock,noteKinds,type Note,type Session} from '../../../shared-types/records'
import TimelineEdits from './TimelineEdits.vue'
import type {TimelineAction} from '../../../shared-types/changes'
import {api,ServiceError} from '../services/api'
import {writeDraft,type Draft,discard} from '../services/drafts'
import {editable_note,editable_fields,compare_edits} from '../../../shared-types/changes'
import {useWorkspace} from '../stores/workspace'
import {notify} from '../services/status'
const props=defineProps<{session:Session;note:Note;readOnly:boolean;at:number;a:number;b:number}>()
const emit=defineEmits<{closed:[];reload:[];saved:[note:Note,before?:Note];remove:[note:Note];action:[value:TimelineAction]}>()
const draft=reactive<Note>({...props.note,...editable_note(props.note)}),ws=useWorkspace()
const targets=computed(()=>props.session.steps.filter(t=>draft.evidence.includes(t.id)||t.start===draft.start||t.end>draft.start&&t.start<draft.end))
const account=ws.user!.id
const parents=computed(()=>props.session.notes.filter(n=>n.id!==draft.id&&['goal','subgoal'].includes(n.kind)))
const conflict=ref<Session>(),state=ref(''),saving=ref(false)
const base=ref(editable_note(props.note)),base_revision=ref(props.session.revision)
const remote=computed(()=>conflict.value?.notes.find(n=>n.id===draft.id))
const changes=computed(()=>compare_edits(base.value,draft,remote.value??props.note))
const history=computed(()=>editable_fields.map(field=>{
    const row=props.session.history.findLast(r=>r.after?.id===draft.id&&JSON.stringify(r.before?.[field])!==JSON.stringify(r.after[field]))
    return {field,by:row?.who??draft.author,at:row?.at.slice(0,19).replace('T',' ')??'Imported'}
}))
let timer=0,local=0,disposed=false,recovery=''
/** Store only this user's current tab and note. */
function persist(remove=false){
    return writeDraft({user:account,session:props.session.id,revision:base_revision.value,current:draft,base:base.value,remove})
}
/** An unfinished recovery remains local until the user explicitly chooses how to merge it. */
function restore(d:Draft):void{
    if(props.readOnly)return
    if(d.base)base.value=d.base
    recovery=d.key
    Object.assign(draft,d.value??{text:d.text,start:d.start,end:d.end})
    base_revision.value=d.revision
    if(d.id&&(!draft.id||props.session.revision!==d.revision))conflict.value=props.session
    state.value='Recovered'
}
/** Only complete existing annotations autosave to the server. New notes require Add. */
function schedule():void{
    if(props.readOnly||disposed||conflict.value)return
    clearTimeout(timer);clearTimeout(local)
    state.value='Editing'
    local=window.setTimeout(()=>void persist().catch(notify),100)
    if(draft.id&&!['secret','password','passwordAgain'].includes(draft.kind))timer=window.setTimeout(()=>void commit().catch(notify),1000)
}
/** Acknowledge the exact version sent and preserve any keystrokes that arrived in flight. */
async function commit():Promise<void>{
    if(props.readOnly||saving.value||!draft.text.trim()||conflict.value)return
    clearTimeout(timer);clearTimeout(local)
    saving.value=true
    state.value='Saving…'
    const before=draft.id?{...props.note,...base.value}:undefined
    const sent=editable_note(draft)
    try{
        const saved=await api.note({...props.session,revision:base_revision.value},{...sent,id:draft.id})
        const dirty=JSON.stringify(sent)!==JSON.stringify(editable_note(draft))
        base.value=editable_note(saved)
        base_revision.value=saved.revision
        if(!dirty)Object.assign(draft,base.value)
        state.value=dirty?'Editing':'Saved'
        await persist(!dirty).catch(notify)
        if(recovery){await discard(recovery);recovery=''}
        emit('saved',saved,before)
        if(dirty)schedule()
    }catch(error){
        state.value='Unsaved'
        await persist().catch(notify)
        if(error instanceof ServiceError&&error.status===409)conflict.value=await api.open(props.session.id)
        else throw error
    }finally{saving.value=false}
}
/** Keep untouched fields from the other author. Require a second decision on further conflict. */
async function override():Promise<void>{
    if(!conflict.value)return
    base_revision.value=conflict.value.revision
    if(remote.value){
        const merged={...editable_note(remote.value),...changes.value.patch}
        base.value=editable_note(remote.value)
        Object.assign(draft,merged)
    }else draft.id=''
    conflict.value=undefined
    await commit()
}
async function clear_local():Promise<void>{
    state.value=''
    clearTimeout(timer);clearTimeout(local)
    await persist(true)
    if(recovery)await discard(recovery)
}
async function use_server():Promise<void>{await clear_local();emit('reload')}
function decide(status:Note['status']){draft.status=status;return commit()}
function remove():void{clearTimeout(timer);clearTimeout(local);emit('remove',props.note)}
async function cancel():Promise<void>{await clear_local();emit('closed')}
onBeforeUnmount(()=>{
    disposed=true;clearTimeout(timer);clearTimeout(local)
    if(['Editing','Unsaved','Saving…'].includes(state.value))void persist().catch(notify)
})
defineExpose({commit,restore})
</script>
<style scoped>fieldset{border:0;min-width:0;margin:0;padding:0}.grid{gap:9px}fieldset select{width:100%}</style>
