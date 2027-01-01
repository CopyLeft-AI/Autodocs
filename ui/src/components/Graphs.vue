<template>
<section class="stack">
    <EventMap v-if="session.notes.length" :session="session" @select="emit('select',$event)"/>
    <div class="between"><h3>Session map</h3><select v-model="axis" aria-label="Time axis"><option>Clock time</option><option>Step order</option></select></div>
    <div class="actions"><button v-for="k in ['All','Mistakes','Fixes','File edits']" :key="k" :class="{active:kind===k}" @click="kind=k">{{k}}</button></div>
    <div v-for="tool in tools" :key="tool.name" class="stack tight">
        <div class="between"><button class="link" @click="filter=filter===tool.name?'':tool.name">{{tool.name}}</button><small>{{tool.steps.length}} steps</small></div>
        <div class="lane">
            <button v-for="item in tool.steps" :key="item.step.id" :style="{left:place(item.step.start,item.index)+'%'}" :class="item.bad?'fail':item.fix?'fix':''" :title="item.step.command||item.step.output" @click="emit('seek',item.step)">{{item.bad?'!':item.fix?'✓':'·'}}</button>
        </div>
    </div>
    <details open><summary>Steps as text</summary><button class="quiet wrap" v-for="item in visible" :key="item.step.id" @click="emit('seek',item.step)"><time>{{clock(item.step.start)}}</time> {{item.step.command||item.step.path||'Output'}}</button></details>
</section>
</template>
<script setup lang="ts">
import EventMap from './EventMap.vue'
import {ref,computed} from 'vue'
import {type Session,type Note,type Step,clock} from '../../../shared-types/records'
const props=defineProps<{session:Session}>(),emit=defineEmits<{seek:[step:Step];select:[note:Note]}>()
const axis=ref('Clock time'),kind=ref('All'),filter=ref('')
const items=computed(()=>{
 const failures=new Set<string>()
 return props.session.steps.map((step,index)=>{
    const bad=step.exit!==null?step.exit!==0:/failed|error|invalid/i.test(step.output)
    const fix=!bad&&failures.has(step.command)
    if(bad)failures.add(step.command)
    if(fix)failures.delete(step.command)
    return {step,index,bad,fix,tool:step.command.replace(/^sudo +/,'').split(' ')[0]||'Output'}
 }).filter(i=>kind.value==='All'||(kind.value==='Mistakes'?i.bad:kind.value==='Fixes'?i.fix:i.step.diff))
})
const visible=computed(()=>items.value.filter(i=>!filter.value||i.tool===filter.value))
const tools=computed(()=>Array.from(new Set(items.value.map(i=>i.tool))).map(name=>({name,steps:items.value.filter(i=>i.tool===name)})))
const place=(t:number,n:number)=>Math.min(94,94*(axis.value==='Clock time'?t/(props.session.duration||1):n/props.session.steps.length))
</script>
<style scoped>.lane{position:relative;height:25px;border-bottom:1px solid var(--line);margin-right:14px}.lane button{position:absolute;min-height:22px;padding:0;width:18px;background:var(--raised)}.lane button.fail{color:var(--fail)}.lane button.fix{color:var(--pass)}details button{display:flex;width:100%;justify-content:start}</style>
