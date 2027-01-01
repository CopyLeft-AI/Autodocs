<template>
<div class="evidence">
 <div class="tabs">
    <button v-for="name in modes" :key="name" :class="{active:mode===name}" @click="mode=name">{{name}}</button>
    <label class="focus"><input type="checkbox" v-model="focus">Selected range only</label>
 </div>
 <div v-if="mode==='Terminal'" class="playarea">
    <div v-if="highlight&&!focus" class="actions quoted">
        <button v-if="s.access!=='viewer'" @click="emit('quote',highlight)">Quote selection</button>
        <RouterLink :to="{path:'/search',query:{q:highlight}}">Find similar output</RouterLink>
        <button aria-label="Clear selected quotation" @click="highlight=''">Clear</button>
    </div>
    <Playback v-if="!focus" :frames="s.recording.frames" :width="s.recording.width" :height="s.recording.height" :theme="s.recording.theme" :at="at" :line-feed-returns="s.source==='Live recording'" @selected="highlight=$event"/>
    <section v-else class="output stack">
        <time>{{clock(a,true)}} – {{clock(b,true)}}</time>
        <AnsiText :value="selected||'No text in this range'"/>
    </section>
    <section v-if="nextEdit" class="diff">
        <div class="between"><strong>What changed next</strong><button class="link" @click="emit('step',nextEdit)">{{clock(nextEdit.start)}} – {{clock(nextEdit.end)}}</button></div>
        <small>{{nextEdit.path}}</small>
        <pre v-for="(line,index) in nextEdit.diff?.split('\n')" :key="index" :class="paint(line)">{{line}}</pre>
    </section>
 </div>
 <SourcePair v-else-if="mode==='Handover'" :session="s" :at="at" @step="emit('step',$event)" @reload="emit('reload')"/>
 <div v-else-if="mode==='Event XML'" class="output stack">
    <strong v-if="s.recording.reconstructed">Reconstructed events</strong>
    <section v-for="event of shown" :key="event.id">
        <code class="tool">&lt;event start="{{event.start}}" end="{{event.end}}"&gt;</code>
        <div class="node"><code class="action">&lt;user_input&gt;</code><AnsiText :value="event.command"/><code class="action">&lt;/user_input&gt;</code>
        <code class="good">&lt;system_output&gt;</code><AnsiText :value="event.output"/><code class="good">&lt;/system_output&gt;</code></div>
        <code class="tool">&lt;/event&gt;</code>
    </section>
    <small v-if="!shown.length">Original content unavailable for this range.</small>
 </div>
 <div v-else-if="mode==='File edits'" class="diff scroll">
    <article v-for="event in edits" :key="event.id">
      <button class="link" @click="emit('step',event)">{{clock(event.start)}} · {{event.path}}</button>
      <RouterLink v-if="event.path" :to="{path:'/search',query:{q:event.path,path:event.path}}">View changes across recordings</RouterLink>
      <pre v-for="(line,i) in event.diff?.split('\n')" :key="i" :class="paint(line)">{{line}}</pre>
    </article>
    <p v-if="!edits.length">No file changes were recorded in this selection. A terminal recording alone may only show the editor being opened.</p>
 </div>
 <div v-else class="scroll stack transcript">
    <div v-for="event of shown" :key="event.id">
        <button class="link" @click="emit('step',event)">{{clock(event.start)}} · {{event.command||'Terminal output'}}</button>
        <AnsiText :value="event.output"/>
        <small>{{event.exit===null?'Exit status not recorded':'Exit status '+event.exit}} {{event.cwd}}</small>
    </div>
 </div>
</div>
</template>
<script setup lang="ts">
import {computed,ref} from 'vue'
import {clock,type Session,type Step} from '../../../shared-types/records'
import Playback from './Playback.vue'
import SourcePair from './SourcePair.vue'
import AnsiText from './AnsiText.vue'
const props=defineProps<{s:Session;at:number;a:number;b:number;step?:Step}>(),emit=defineEmits<{step:[step:Step];reload:[];quote:[text:string]}>()
const highlight=ref('')
const focus=defineModel<boolean>('focus',{required:true})
const modes=['Terminal','File edits','Event XML','Transcript','Handover']
const mode=defineModel<string>('mode',{default:'Terminal'})
const shown=computed(()=>props.s.steps.filter(n=>!focus.value||n.start===props.a||n.end>props.a&&n.start<props.b))
const edits=computed(()=>shown.value.filter(e=>e.diff||e.path))
const selected=computed(()=>props.s.recording.frames.filter(f=>f[0]>=props.a&&f[0]<=props.b&&f[1]==='o').map(f=>f[2]).join(''))
const nextEdit=computed(()=>props.step&&props.s.steps.find(row=>row.start>=props.step!.end&&row.diff))
const paint=(line:string)=>line.startsWith('+')?'good':line.startsWith('-')?'bad':''
</script>
<style scoped>
.evidence{min-width:0;min-height:0;display:grid;grid-template-rows:auto minmax(0,1fr)}
.quoted{padding:10px 18px}
.tabs{padding:9px 18px 0}.focus{margin-left:auto;font-size:.81rem;color:var(--tool)}
.playarea{min-width:0;display:flex;flex-direction:column;overflow:auto}
.output,.transcript{padding:22px;background:var(--term);color:#eaf4ff;overflow:auto;min-height:190px;height:100%}
.output .tool{color:#83c8ff}.output .action{color:#ffca74}.output .good{color:#76e2bb}.node{padding:8px 18px;display:grid;gap:4px;border-left:1px solid #416888}
.transcript small{color:#acc4d8}.transcript button{color:#9edbff}
.diff{padding:18px 20px;overflow:auto;flex-shrink:0;max-height:55%}
.diff.scroll{max-height:none}.diff pre{padding:3px 8px}.diff pre.good{background:#52d0af18}.diff pre.bad{background:#ed7d7818}
</style>
