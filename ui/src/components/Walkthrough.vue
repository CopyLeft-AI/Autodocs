<template>
 <article class="stack guide-reader">
    <div><small>{{edition.author}} · revision {{edition.revision}}</small><h1>{{edition.title}}</h1><p>{{edition.description}}</p></div>
    <div v-if="edition.parameters?.length" class="sheet stack">
        <h3>Adapt the examples</h3>
        <label v-for="p of edition.parameters" :key="p.name">{{p.name}} · {{p.kind}}
            <input v-model="values[p.name]" :placeholder="p.example">
            <small v-if="values[p.name]&&!valid_parameter(p,values[p.name])" class="danger">Invalid value. The placeholder stays visible.</small>
            <small v-else-if="values[p.name]&&!p.tested.includes(values[p.name])" class="action">This value hasn’t been checked.</small>
        </label>
    </div>
    <div class="between">
        <label><input type="checkbox" v-model="extras">Troubleshooting and alternatives</label>
        <small>{{checked.length}} checked</small>
    </div>
    <section v-for="({step,index},i) in visible" :id="'instruction-'+index" :key="step.id||index" class="instruction stack" :class="{selected:index===selected}">
        <div class="between">
            <small>{{step.branch==='step'?'Procedure':step.branch}} · {{i+1}} / {{visible.length}}</small>
            <Button class="quiet" @click="emit('select',index)" :label="guest?'Report on this step':'View evidence'"/>
        </div>
        <h3>{{step.title}}</h3>
        <template v-if="practice&&!revealed.has(index)">
            <label>What would you try?<textarea v-model="predictions[index]" placeholder="Predict a command or describe a check"></textarea></label>
            <div class="actions">
                <Button v-if="(hints[index]??0)<(step.hints?.length??0)" label="Next hint" @click="hints[index]=(hints[index]??0)+1"/>
                <Button label="Reveal recorded approach" @click="reveal(index)"/>
            </div>
            <p v-for="hint in step.hints?.slice(0,hints[index]??0)" :key="hint">{{hint}}</p>
        </template>
        <template v-else>
            <p v-if="predictions[index]" class="muted">Your approach · {{predictions[index]}}</p>
            <pre v-if="step.command" class="command">{{step.command}}</pre>
            <pre v-if="step.detail">{{step.detail}}</pre>
            <details v-if="step.reason"><summary>Why?</summary><p>{{step.reason}}</p></details>
            <div v-if="step.expected"><small>Expected observation</small><pre>{{step.expected}}</pre></div>
            <details v-if="step.check||step.expected">
                <summary>Compare my output</summary>
                <label>Paste a result for a local comparison<textarea v-model="observations[index]"></textarea></label>
                <p v-if="observations[index]" :class="matches(step,index)?'good':'action'">
                    {{matches(step,index)?'The expected text appeared. Confirm the outcome yourself.':'The output differs. Check the environment before continuing.'}}
                </p>
                <button v-if="observations[index]&&!matches(step,index)" @click="extras=true;emit('select',index)">Show troubleshooting</button>
            </details>
            <label><input type="checkbox" :value="index" v-model="checked" @change="emit('select',index)">I checked this step</label>
        </template>
    </section>
 </article>
</template>
<script setup lang="ts">
// External
import {ref,computed} from 'vue'
import Button from 'primevue/button'
// Ours
import type {Edition,Instruction} from '../../../shared-types/records'
import {substitute,valid_parameter} from '../../../shared-types/guides'
const props=defineProps<{edition:Edition;practice:boolean;selected:number;guest?:boolean}>()
const emit=defineEmits<{select:[index:number]}>()
const checked=defineModel<number[]>('checked',{required:true})
const values=ref<Record<string,string>>({}),observations=ref<Record<number,string>>({})
const extras=ref(!props.practice&&!['step','prerequisite'].includes(props.edition.instructions[props.selected]?.branch)),revealed=ref(new Set<number>()),predictions=ref<Record<number,string>>({}),hints=ref<Record<number,number>>({})
const visible=computed(()=>{
    const list=props.edition.instructions.map((step,index)=>({step:substitute(step,props.edition.parameters??[],values.value),index}))
        .filter(({step})=>extras.value||['step','prerequisite'].includes(step.branch))
    if(!props.practice)return list
    const end=list.findIndex(row=>!revealed.value.has(row.index))
    return end<0?list:list.slice(0,end+1)
})
/** Show one exercise at a time to avoid revealing future solutions. */
function reveal(index:number):void{revealed.value.add(index);emit('select',index)}
/** A matching substring is a human review aid, never automatic certification. */
function matches(step:Instruction,index:number):boolean{
    const expected=step.check?.trim()||step.expected.trim()
    return !!expected&&observations.value[index]?.includes(expected)
}
</script>
<style scoped>
.guide-reader{min-width:0}.guide-reader h1{font-size:clamp(22px,3vw,38px);line-height:1.2}
.instruction{border-left:3px solid var(--line);padding:16px 21px;overflow-wrap:anywhere}
.instruction h3{font-size:19px;line-height:1.4}.selected{border-color:var(--action);background:var(--select)}
.command{padding:16px;background:var(--term);color:#e4f2ff;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere}
</style>
