<template>
 <section class="stack">
  <select v-model="layer" aria-label="Graph timeline"><option v-for="l in session.layers" :key="l.id" :value="l.id">{{l.name}}</option></select>
  <div class="tabs"><button v-for="tab in ['Event graph','Goal map','Steps per tool']" :key="tab" :aria-pressed="mode===tab" :class="{active:mode===tab}" @click="mode=tab">{{tab}}</button></div>
  <template v-if="mode==='Goal map'">
    <small>{{map.loose}} steps outside goals</small>
    <div class="goals">
      <div v-for="box in map.boxes" :key="box.annotation.id" :style="{gridColumn:box.column+1,gridRow:Math.round(box.row*2)+1}">
        <button @click="emit('select',box.annotation)">{{box.annotation.text}}<small>{{box.steps}} steps · {{box.errors}} errors · {{box.annotation.result}}</small></button>
        <button v-if="box.inside" @click="toggle(box.annotation.id)">{{box.isOpen?'Collapse':'Expand'}} {{box.inside}} goals</button>
      </div>
    </div>
  </template>
  <section v-else-if="mode==='Steps per tool'">
    <details v-for="group of stepsPerTool(roots)" :key="group.program??''">
      <summary>{{group.program||'Unassigned'}} · {{group.steps.length}} steps · {{group.errors}} errors</summary>
      <button class="link wrap" v-for="n of group.steps" :key="n.id" @click="emit('select',n)">{{clock(n.start)}} {{n.text}}</button>
    </details>
  </section>
  <div v-else class="events">
    <button v-for="(n,i) of events" :key="n.id" :class="{bad:n.kind==='mistake'||n.result==='failure',fixed:n.kind==='fix'}" :style="{gridColumn:snake(i,2).column+1,gridRow:snake(i,2).row+1}" @click="emit('select',n)">
      <small>{{i+1}} · {{n.tool||actorOf(keys,n)}} · {{clock(n.start)}}</small>{{n.text}}
      <small>{{n.kind==='mistake'?'Error':n.kind==='fix'?'Repair':n.result}} {{i+1===events.length?'':i%2?'↓':i%4?'←':'→'}}</small>
    </button>
  </div>
 </section>
</template>
<script setup lang="ts">
import {conversationRecording} from '../../../shared-types/echo'
import {computed,ref} from 'vue'
import {clock,type Note,type Session} from '../../../shared-types/records'
import {tree,stepsPerTool,goalMap,snake,actorOf} from '../../../shared-types/event-map'
const props=defineProps<{session:Session}>()
const emit=defineEmits<{select:[n:Note]}>()
const mode=ref('Event graph'),layer=ref(props.session.notes.at(-1)?.layer??props.session.layers[0]?.id)
const closed=ref(new Set<string>())
function toggle(id:string){if(closed.value.has(id))closed.value.delete(id);else closed.value.add(id)}
const keys=computed(()=>conversationRecording(props.session.recording).frames.filter(f=>f[1]==='i').map(f=>f[0]*1000))
const roots=computed(()=>tree(props.session.notes.filter(n=>n.layer===layer.value)))
const map=computed(()=>goalMap(roots.value,keys.value,id=>!closed.value.has(id)))
const events=computed(()=>Array.from(leaves(roots.value)))
function* leaves(nodes:ReturnType<typeof tree>):Generator<ReturnType<typeof tree>[number]['annotation']>{
 for(const n of nodes){
    if(n.children.length)yield* leaves(n.children)
    else yield n.annotation
 }
}
</script>
<style scoped>
.events,.goals{display:grid;gap:.45rem;overflow:auto;max-height:48vh}
.events{grid-template-columns:repeat(2,minmax(0,1fr))}
.goals{grid-auto-columns:11rem}
.events button,.goals button{display:block;width:100%;text-align:left;overflow-wrap:anywhere;white-space:normal;border-left:3px solid var(--tool)}
.events .bad{border-color:var(--fail)}.events .fixed{border-color:var(--pass)}
small{display:block;font-size:.74rem;line-height:1.55}
</style>
