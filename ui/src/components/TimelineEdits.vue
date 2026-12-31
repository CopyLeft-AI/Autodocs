<template>
 <details class="sheet" v-if="note.text!=='[PRIVATE]'" @input.stop @change.stop>
    <summary>Split, combine or question this note</summary>
    <div class="stack">
        <small>Playhead at {{clock(at,true)}}. Move it inside this note to split.</small>
        <Button type="button" label="Split at playhead" :disabled="at<=note.start||at>=note.end" @click="emit('action',{action:'split',id:note.id,at})"/>
        <template v-if="matches.length">
           <label>Combine with
            <select v-model="with_id">
               <option value="">Select another note</option>
               <option v-for="match of matches" :key="match.id" :value="match.id">{{clock(match.start)}} · {{match.text.slice(0,55)}}</option>
            </select>
           </label>
           <Button type="button" label="Combine and review" :disabled="!with_id" @click="combine"/>
        </template>
        <template v-if="['goal','subgoal'].includes(note.kind)">
            <small>A and B select another period of work on this goal.</small>
            <Button type="button" label="Continue goal in selection" :disabled="!(b<note.start||a>note.end)" @click="emit('action',{action:'resume',id:note.id,start:a,end:b})"/>
            <RouterLink v-for="other in periods" :key="other.id" :to="{query:{note:other.id,at:other.start}}">{{clock(other.start)}} · {{other.text}}</RouterLink>
        </template>
        <label>What needs clarification?<textarea v-model="reason" maxlength="800" @input.stop @change.stop></textarea></label>
        <Button type="button" label="Defer and ask in interview" :disabled="!reason.trim()" @click="emit('action',{action:'challenge',id:note.id,reason})"/>
    </div>
 </details>
</template>
<script setup lang="ts">
// External
import {ref,computed} from 'vue'
import Button from 'primevue/button'
// Ours
import {clock,type Note,type Session} from '../../../shared-types/records'
import type {TimelineAction} from '../../../shared-types/changes'
const props=defineProps<{session:Session;note:Note;at:number;a:number;b:number}>()
const emit=defineEmits<{action:[value:TimelineAction]}>()
const reason=ref(''),with_id=ref('')
const matches=computed(()=>props.session.notes.filter(n=>n.id!==props.note.id&&n.layer===props.note.layer&&n.parent===props.note.parent&&n.text!=='[PRIVATE]').sort((x,y)=>x.start-y.start))
const periods=computed(()=>props.session.notes.filter(n=>props.note.goal&&n.goal===props.note.goal&&n.id!==props.note.id))
/** The chosen note remains the parent of the joined range. */
function combine():void{
    if(!confirm('Combine the text and evidence into this note? Both originals will remain in history.'))return
    emit('action',{action:'join',id:props.note.id,with:with_id.value})
}
</script>
