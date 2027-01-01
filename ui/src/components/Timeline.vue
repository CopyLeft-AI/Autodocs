<template>
<section class="timeline" tabindex="-1" aria-label="Recording tracks">
 <div class="between toolbar">
    <div class="actions">
        <Button class="quiet" :aria-label="playing?'Pause':'Play'" @click="emit('toggle')"><IconPlayerPauseFilled v-if="playing"/><IconPlayerPlayFilled v-else/></Button>
        <input aria-label="Playhead time" class="clock" :value="inputTime??clock(at,true)" @input="inputTime=($event.target as HTMLInputElement).value" @blur="jump" @keydown.enter.prevent.stop="finish" @keydown.esc.prevent.stop="cancel" @focus="pause" title="Enter seconds or hours:minutes:seconds">
        <time>/ {{clock(session.duration,true)}}</time>
        <select v-model.number="speed" aria-label="Playback speed"><option v-for="value of [.25,.5,1,1.5,2,4,8,16]" :key="value" :value="value">{{value}}×</option></select>
        <label v-if="pauses.length" :title="clock(idle/1000)+' idle · '+clock(session.duration-idle/1000)+' active'"><input type="checkbox" :checked="short" @change="compress=!short">Short pauses</label>
        <label><input type="checkbox" v-model="skip">Skip idle</label>
    </div>
    <div class="actions">
        <Button title="Set range start" class="quiet" @click="emit('mark','a')">A <time>{{clock(a,true)}}</time></Button>
        <Button title="Set range end" class="quiet" @click="emit('mark','b')">B <time>{{clock(b,true)}}</time></Button>
        <Button v-if="session.access!=='viewer'" class="quiet action" label="C  Annotate" @click="emit('create')"/>
        <label><input type="checkbox" v-model="loop">Loop</label>
    </div>
    <div class="actions">
        <button v-if="currentWindow" class="quiet" :aria-pressed="showWindows" @click="showWindows=!showWindows">Window {{sizeText(currentWindow)}}</button>
        <Button class="quiet" label="Fit" @click="zoom=1"/>
        <Button class="quiet" aria-label="Zoom out" @click="scale(.5)"><IconMinus/></Button>
        <Button class="quiet" aria-label="Zoom in" @click="scale(2)"><IconPlus/></Button>
        <Button class="quiet" :class="{active:follow}" :aria-pressed="follow" label="Follow" @click="follow=!follow"/>
        <label><input type="checkbox" v-model="snap">Snap</label>
    </div>
 </div>
 <div class="tracks">
    <div class="labels">
        <button class="link" v-if="session.access!=='viewer'" @click="emit('layer')">+ Timeline</button><div v-else>Time</div>
        <div>Terminal</div><div v-if="preview?.length">AI, running</div><div v-if="showWindows">Window</div>
        <div v-for="row in layers" :key="row.id" :style="{height:row.height+'px'}">
            <button type="button" class="quiet fill" :style="{color:row.color}" :aria-pressed="pinned.has(row.id)" @dblclick.prevent="rename(row.id)" @keydown.f2.prevent="rename(row.id)" @click="pin(row.id)" :title="row.name+(session.access==='viewer'?' · pin track':' · pin track, double-click or press F2 to rename')">{{pinned.has(row.id)?'• ':''}}{{row.name}}</button>
            <button class="quiet" :aria-label="(muted.has(row.id)?'Show ':'Hide ')+row.name" :aria-pressed="muted.has(row.id)" @click="mute(row.id)"><IconEyeOff v-if="muted.has(row.id)"/><IconEye v-else/></button>
        </div>
    </div>
    <div class="trackscroll" ref="scroll" @wheel="wheel">
        <div ref="surface" class="surface" :style="{width:100*zoom+'%'}" @pointerdown="begin($event)" @pointermove="move" @pointerup="end" @pointercancel="drag=undefined">
            <div class="ruler">
                <time v-for="tick in ticks" :key="tick" :style="{left:percent(tick)}">{{clock(tick,span/zoom<10)}}</time>
            </div>
            <div class="strip">
                <span v-for="step in session.steps" :key="step.id" :title="step.command" class="block command" :style="bar(step.start,step.end)">{{step.command}}</span>
            </div>
            <div v-if="preview?.length" class="strip">
                <button v-for="n in preview" :key="n.id" class="block" :style="bar(n.start,n.end)" :title="n.text" @pointerdown.stop @click="emit('preview',n)">{{n.text}}</button>
            </div>
            <div v-if="showWindows" class="strip">
                <button v-for="w in sizes" :key="w.startMs" class="block" :style="bar(w.startMs/1000,w.endMs/1000)" :title="sizeText(w)" @pointerdown.stop @click="emit('seek',w.startMs/1000)">{{sizeText(w)}}</button>
            </div>
            <div class="strip" v-for="row in layers" :key="row.id" :style="{height:row.height+'px'}">
                <template v-if="!muted.has(row.id)">
                <button v-for="item of row.items" :key="item.note.id" class="block note" :class="{chosen:item.note.id===selected}" :title="item.note.text" @pointerdown.stop="begin($event,item.note)" @click.stop="!$event.detail&&emit('select',item.note)" :style="{...bar(item.note.start,item.note.end),top:4+item.lane*33+'px',borderLeftColor:row.color}">
                    <i data-grip="left"></i>{{item.note.text}}<i data-grip="right"></i>
                </button>
                </template>
            </div>
            <div class="selection" :style="bar(Math.min(a,b),Math.max(a,b))"></div>
            <div class="needle" :style="{left:percent(at)}"></div>
        </div>
    </div>
 </div>
</section>
</template>
<script setup lang="ts">
import {computed,ref,watch,nextTick} from 'vue'
import {IconEye,IconEyeOff,IconPlayerPauseFilled,IconPlayerPlayFilled,IconMinus,IconPlus} from '@tabler/icons-vue'
import Button from 'primevue/button'
import {clock,parse_clock,type Note,type Session} from '../../../shared-types/records'
import {sizeAt,sizeText,windowSizes} from '../../../shared-types/window-size'
import {findPauses,pausedTime,shortenPauses} from '../../../shared-types/pauses'
import {notify} from '../services/status'
const props=defineProps<{session:Session;preview?:Note[];at:number;a:number;b:number;selected:string;playing:boolean}>()
const speed=defineModel<number>('speed',{required:true}),skip=defineModel<boolean>('skip',{required:true}),loop=defineModel<boolean>('loop',{required:true}),zoom=defineModel<number>('zoom',{required:true})
const emit=defineEmits<{preview:[n:Note];seek:[t:number];mark:[end:'a'|'b'];range:[a:number,b:number];toggle:[];select:[n:Note];edit:[n:Note];create:[];layer:[id?:string]}>()
const follow=ref(true),scroll=ref<HTMLDivElement>(),surface=ref<HTMLDivElement>(),muted=ref(new Set<string>())
const snap=ref(false),pinned=ref(new Set<string>())
/** Sort once per source revision. Snap remains optional and Alt temporarily disables it. */
const edges=computed(()=>[0,props.session.duration,...props.session.steps.flatMap(t=>[t.start,t.end]),
    ...props.session.notes.flatMap(n=>[n.start,n.end]),...props.session.questions.map(q=>q.at),
    ...props.session.recording.frames.filter(f=>f[1]==='m').map(f=>f[0])].sort((a,b)=>a-b))
/** Pinning is presentation-only and never reorders the shared recording. */
function pin(id:string):void{
    if(pinned.value.has(id))pinned.value.delete(id)
    else pinned.value.add(id)
}
const showWindows=ref(false)
const sizes=computed(()=>windowSizes(props.session.recording))
const currentWindow=computed(()=>sizeAt(sizes.value,props.at*1000))
const compress=ref<boolean>()
const pauses=computed(()=>findPauses(props.session.recording.frames.map(f=>({timeMs:f[0]*1000})),props.session.duration*1000))
const idle=computed(()=>pausedTime(pauses.value,0,props.session.duration*1000))
const short=computed(()=>compress.value??(idle.value>props.session.duration*500))
const axis=computed(()=>shortenPauses(short.value?pauses.value:[],props.session.duration*1000))
const view=(t:number)=>axis.value.toView(t*1000)/1000
const real=(t:number)=>axis.value.toReal(t*1000)/1000
const span=computed(()=>Math.max(.001,axis.value.durationMs/1000))
const percent=(t:number)=>100*view(t)/span.value+'%'
const layers=computed(()=>[...props.session.layers].sort((a,b)=>Number(pinned.value.has(b.id))-Number(pinned.value.has(a.id))).map(track=>{
 const ends:number[]=[]
 const items=props.session.notes.filter(n=>n.layer===track.id).sort((a,b)=>a.start-b.start).map(note=>{
    let lane=ends.findIndex(t=>t<=note.start)
    if(lane===-1)lane=ends.length
    ends[lane]=note.end
    return {note,lane}
 })
 return {...track,items,height:Math.max(1,muted.value.has(track.id)?1:ends.length)*33+7}
}))
const ticks=computed(()=>{
 const size=span.value/(10*zoom.value),magnitude=10**Math.floor(Math.log10(size))
 const step=([1,2,5,10].find(n=>n*magnitude>=size)??10)*magnitude
 return Array.from({length:Math.min(5000,Math.ceil(span.value/step))},(_,i)=>real(i*step))
})
interface Drag {time:number;x:number;note?:Note;grip?:string;start:number;end:number}
const drag=ref<Drag>()
const bar=(a:number,b:number)=>({left:percent(a),width:100*Math.max(0,view(b)-view(a))/span.value+'%'})
function mute(id:string){if(muted.value.has(id))muted.value.delete(id);else muted.value.add(id)}
function pause(){if(props.playing)emit('toggle')}
const inputTime=ref<string>()
/** Keep the operator's draft stable while new frames arrive. Commit once on blur. */
function jump(e:FocusEvent):void {
    const input=e.target as HTMLInputElement
    const pending=inputTime.value
    inputTime.value=undefined
    input.value=clock(props.at,true)
    if(pending===undefined)return
    const t=parse_clock(pending)
    if(t===undefined||t>props.session.duration){
        notify(new Error('Enter seconds or a time between 00:00 and '+clock(props.session.duration,true)))
        return
    }
    emit('seek',t)
}
function finish(e:KeyboardEvent):void{
    const input=e.currentTarget as HTMLInputElement
    input.blur()
    input.closest<HTMLElement>(".timeline")?.focus({preventScroll:true})
}
function cancel(e:KeyboardEvent):void{
    inputTime.value=undefined
    finish(e)
}
function rename(id:string):void{
    if(props.session.access!=='viewer')emit('layer',id)
}
function place(e:PointerEvent):number{
 const r=surface.value!.getBoundingClientRect()
 const time=Math.max(0,Math.min(props.session.duration,real((e.clientX-r.left)*span.value/r.width)))
 if(!snap.value||e.altKey)return time
 const values=edges.value
 let a=0,b=values.length
 while(a<b){
    const mid=(a+b)>>>1
    if(values[mid]<time)a=mid+1
    else b=mid
 }
 const next=values[a]??time,prev=values[a-1]??next
 const best=next-time<time-prev?next:prev
 return Math.abs(view(best)-view(time))*r.width/span.value<=9?best:time
}
function begin(e:PointerEvent,note?:Note){
 if(e.button!==0)return
 pause();surface.value!.setPointerCapture(e.pointerId)
 const time=place(e)
 drag.value={time,x:e.clientX,note,grip:(e.target as HTMLElement).dataset.grip,start:note?.start??time,end:note?.end??time}
 if(!note)emit('seek',time)
}
function move(e:PointerEvent){
 const d=drag.value
 if(!d||Math.abs(e.clientX-d.x)<3)return
 const time=place(e),offset=time-d.time
 if(!d.note){emit('range',Math.min(time,d.time),Math.max(time,d.time));emit('seek',time);return}
 if(props.session.access==='viewer')return
 if(d.grip==='left')d.start=Math.min(time,d.end)
 else if(d.grip==='right')d.end=Math.max(time,d.start)
 else{
    const shift=Math.max(-d.note.start,Math.min(offset,props.session.duration-d.note.end))
    d.start=d.note.start+shift;d.end=d.note.end+shift
 }
 emit('range',d.start,d.end)
}
function end(e:PointerEvent){
 const d=drag.value;drag.value=undefined
 if(!d?.note)return
 if(Math.abs(e.clientX-d.x)<3||props.session.access==='viewer')emit('select',d.note)
 else emit('edit',{...d.note,start:d.start,end:d.end})
}
function wheel(event:WheelEvent){
 const node=scroll.value
 if(!node)return
 follow.value=false
 if(event.ctrlKey){
    event.preventDefault()
    const x=event.clientX-node.getBoundingClientRect().left
    const ratio=(node.scrollLeft+x)/node.scrollWidth
    zoom.value=Math.min(400,Math.max(1,zoom.value*(event.deltaY<0?1.25:.8)))
    void nextTick(()=>{node.scrollLeft=ratio*node.scrollWidth-x})
 }else if(event.shiftKey){
    event.preventDefault()
    node.scrollLeft+=event.deltaX||event.deltaY
 }
}
function scale(factor:number){zoom.value=Math.max(1,Math.min(400,zoom.value*factor));follow.value=true}
watch([()=>props.at,zoom,follow,short],async()=>{
 if(!follow.value||drag.value)return
 await nextTick()
 const node=scroll.value;if(!node)return
 const x=node.scrollWidth*view(props.at)/span.value
 if(x>node.scrollLeft+node.clientWidth-22||x<node.scrollLeft+10)node.scrollLeft=Math.max(0,x-node.clientWidth*.3)
})
</script>
<style scoped>
.timeline{border-top:1px solid var(--line);background:var(--bg);min-height:145px}
.toolbar{padding:9px 16px;gap:8px}.toolbar time,.clock{font-family:var(--mono);font-size:14px}.clock{width:128px;color:var(--action)}
.tracks{display:grid;grid-template-columns:154px minmax(0,1fr);max-height:26vh;overflow-y:auto}
.labels>div,.labels>button,.strip,.ruler{height:40px;display:flex;align-items:center;font-size:.86rem}
.labels{padding:0 6px 0 15px;background:var(--bar);color:var(--muted)}
.labels button.fill{min-width:0;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
.trackscroll{overflow-x:auto}.surface{position:relative;cursor:crosshair;touch-action:pan-y;user-select:none;overflow:hidden}
.strip{position:relative;border-top:1px solid var(--line)}
.ruler time{position:absolute;color:var(--muted);font-size:12px;padding-left:4px;border-left:1px solid var(--line)}
.block{position:absolute;display:block;padding:4px 8px;top:5px;height:29px;min-height:0;min-width:5px;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border:none;border-right:2px solid var(--bg);border-radius:4px;background:var(--raised);font-size:13px;font-weight:500;line-height:20px}
.command{padding:4px 0;font-family:var(--mono);color:var(--tool)}.note{border-left:3px solid;cursor:grab}.chosen{outline:2px solid var(--action);z-index:1}
.note i{position:absolute;left:0;top:0;width:6px;bottom:0;cursor:ew-resize}.note i:last-child{left:auto;right:0}
.selection,.needle{position:absolute;pointer-events:none;bottom:0;top:32px}
.selection{background:#ffcb7614;outline:1px dashed #ffcb7680}.needle{width:2px;background:var(--action);z-index:2}
.needle:before{content:'';position:absolute;top:-7px;left:-4px;border-left:5px solid transparent;border-right:5px solid transparent;border-top:9px solid var(--action)}
@media(max-width:690px){.tracks{grid-template-columns:105px minmax(0,1fr)}.clock{width:118px}.toolbar{padding:8px}}
</style>
