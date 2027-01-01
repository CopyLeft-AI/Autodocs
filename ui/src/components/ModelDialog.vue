<template>
<Dialog v-model:visible="show" :header="fresh?'How would you like to annotate?':'New analysis'" modal :draggable="false">
 <div v-if="config" class="stack">
    <p>Each run adds a timeline. Your existing work stays editable.</p>
    <Button label="Annotate by hand" @click="show=false"/>
    <Button label="Use local rules" @click="begin(true)" :disabled="busy"/>
    <hr>
    <div v-for="stage of stages" :key="stage" class="stack tight">
        <label v-if="profiles(stage).length">{{stage==='boundaries'?'Boundary provider':'Description provider'}}
          <select :value="profile_id(stage)" @change="pick(stage,($event.target as HTMLSelectElement).value)">
             <option value="">Workspace default</option>
             <option v-for="p in profiles(stage)" :value="p.id" :key="p.id">{{p.name}}</option>
          </select>
        </label>
        <label>{{stage==='boundaries'?'Where events begin':'Describe each event'}}
          <select v-model="options[stage==='boundaries'?'boundaryModel':'annotateModel']">
             <option v-for="name in available(stage)" :key="name" :value="name">{{model(stage).provider==='rules'?'Local rules':name}}</option>
          </select>
        </label>
        <small>{{model(stage).provider}} · {{model(stage).local?'On this server':'Remote provider'}} · {{model(stage).context}} tokens of context</small>
    </div>
    <small v-if="canReadConversation&&options.promptStyle==='conversation'">Server setup · <code>bun run setup:conversation</code></small>
    <label v-if="canReadConversation">How models read recordings
        <select v-model="options.promptStyle"><option value="trained">Sliding windows</option><option value="conversation">Conversation · events, goals and outcomes</option></select>
    </label>
    <label>Maximum words per explanation<input type="number" v-model.number="options.summaryWordLimit" min="5" max="500"></label>
    <label><input v-model="options.allowThinking" type="checkbox">Allow thinking on supported models</label>
    <small v-if="config.keepTraces">This workspace stores model prompts and responses for inspection.</small>
    <details><summary>What the models can see</summary>
        <small>After filtering private ranges, each request includes the selected terminal evidence, timing and a window of earlier results. The legacy service receives the full cleaned cast.</small>
        <pre v-for="step in session.steps.slice(0,6)" :key="step.id">{{step.command+'\n'+(step.diff||step.output).slice(0,400)}}</pre>
    </details>
    <p class="bad" v-if="blocked">Remote calls require permission in workspace settings and this recording’s Details.</p>
    <Button label="Run selected models" class="primary" :disabled="busy||blocked" @click="begin(false)"/>
    <RouterLink to="/settings?tab=analysis">Model settings</RouterLink>
 </div>
</Dialog>
</template>
<script setup lang="ts">
import {ref,reactive,computed,watch} from 'vue'
import Dialog from 'primevue/dialog'
import Button from 'primevue/button'
import {api} from '../services/api'
import type {Session} from '../../../shared-types/records'
import type {Settings,RunOptions,Model,Stage,ModelProfile} from '../../../shared-types/models'
const props=defineProps<{session:Session;fresh:boolean}>(),show=defineModel<boolean>({required:true})
const emit=defineEmits<{started:[id:string]}>()
const config=ref<Settings>(),busy=ref(false),stages=['boundaries','annotate'] as const
const options=reactive<RunOptions>({boundaryModel:'',annotateModel:'',summaryWordLimit:65,allowThinking:false,rules:false})
const profiles=(stage:Stage):ModelProfile[]=>config.value?.profiles?.filter(p=>p.stage===stage)??[]
const profile_id=(stage:Stage):string=>(stage==='boundaries'?options.boundaryProfile:options.annotateProfile)??''
const model=(stage:Stage):Model=>profiles(stage).find(p=>p.id===profile_id(stage))?.model??config.value![stage]
/** Names may be shared by independent local and hosted providers. */
function available(stage:Stage):string[]{
    const m=model(stage)
    return [...new Set([m.model,...m.alternatives])]
}
/** Update both fields together, so a previous endpoint's model is never submitted by accident. */
function pick(stage:Stage,id:string):void{
    options[stage==='boundaries'?'boundaryProfile':'annotateProfile']=id||undefined
    options[stage==='boundaries'?'boundaryModel':'annotateModel']=model(stage).model
}
const canReadConversation=computed(()=>config.value&&stages.every(key=>!['legacy','rules'].includes(model(key).provider)))
const blocked=computed(()=>config.value&&stages.some(key=>!model(key).local)&&!(config.value.allowCloud&&props.session.allowCloud))
watch(show,async value=>{
    if(!value)return
    const c=await api.settings()
    config.value=c
    for(const stage of stages)pick(stage,'')
    options.promptStyle=c.promptStyle??'trained'
    options.summaryWordLimit=c.summaryWordLimit??65
},{immediate:true})
async function begin(rules:boolean){
 busy.value=true
 try{const j=await api.analyze(props.session,{...options,rules,promptStyle:canReadConversation.value?options.promptStyle:'trained'});emit('started',j.id);show.value=false}
 finally{busy.value=false}
}
</script>
