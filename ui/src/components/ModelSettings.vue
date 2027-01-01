<template>
<fieldset class="sheet stack" :disabled="disabled">
 <div class="between">
    <h3>{{title}}</h3>
    <span v-if="disabled||m.provider==='rules'||m.provider==='ssh'||endpoint" class="location" :class="{remote:!m.local}">
      <IconServer v-if="m.local" :size="16"/><IconCloud v-else :size="16"/>{{m.local?'Local':'Remote'}}
    </span>
 </div>
 <label>Inference source<select :value="m.provider" @change="choose"><option v-for="name of providers" :key="name" :value="name">{{labels[name]}}</option></select></label>
 <template v-if="m.provider!=='rules'">
    <SshSettings v-if="m.provider==='ssh'" v-model="m" :disabled="disabled" :saved="saved" :stage="stage" :profile="profile"/>
    <template v-else-if="!disabled">
      <label>Endpoint URL<InputText type="url" :model-value="m.url" @update:model-value="edit_url" :placeholder="endpoints[m.provider]" :aria-invalid="!endpoint"/></label>
      <div v-if="m.provider==='legacy'" class="actions">
        <Button class="quiet" label="Conversation service" @click="useConversation"/>
        <small>Use /jobs for live results. The service chooses both models from its config file.</small>
      </div>
      <div class="destination" aria-live="polite">
        <code v-if="endpoint"><b>POST</b> {{destination}}</code>
        <small v-else class="bad">Use HTTPS or a local HTTP address without credentials, query parameters or fragments.</small>
        <Button v-if="m.url!==endpoints[m.provider]" type="button" class="quiet" label="Use default URL" @click="reset_url"/>
      </div>
    </template>
    <label v-if="m.provider!=='ssh'||m.ssh?.engine==='llamacpp'">{{m.provider==='ssh'?'Model alias':'Model'}}<InputText v-model="m.model"/></label>
    <label>Model version or digest<InputText v-model="m.revision" placeholder="Optional version label"/></label>
    <label v-if="title.includes('Model 0')&&['llamacpp','ollama'].includes(m.provider)"><input v-model="m.raw" type="checkbox">Use the raw completions endpoint</label>
    <details>
        <summary>Cost estimate</summary>
        <div class="grid">
            <label>Input per million tokens<input type="number" step="any" min="0" v-model.number="m.inputPrice"></label>
            <label>Output per million tokens<input type="number" step="any" min="0" v-model.number="m.outputPrice"></label>
        </div>
        <small>Enter both prices in the same currency. Leave both blank for unknown cost.</small>
    </details>
    <label>Other model choices, one per line<textarea :value="m.alternatives.join('\n')" @change="m.alternatives=($event.target as HTMLTextAreaElement).value.split('\n').map(s=>s.trim()).filter(Boolean)"></textarea></label>
    <template v-if="m.provider!=='ssh'">
    <label>Provider key<input type="password" :value="m.key??''" :placeholder="m.hasKey?'Stored · leave unchanged':'Optional'" autocomplete="off" @input="m.key=($event.target as HTMLInputElement).value"></label>
    <label><input type="checkbox" v-model="m.local" :disabled="!endpoint||!loopback(endpoint)">Run locally on this server</label>
    <small>Only loopback addresses can be treated as local. Changing the endpoint clears the old key.</small>
    </template>
    <div class="grid"><label v-for="f of numbers" :key="f[0]">{{f[1]}}<input type="number" v-model.number="m[f[0]]" :min="f[2]" :step="f[0]==='temperature'?0.1:1"/></label></div>
    <label v-if="m.provider==='ollama'">Ollama reasoning effort<select v-model="m.effort"><option>low</option><option>medium</option><option>high</option></select></label>
 </template>
 <p v-else class="muted">Uses the recording and local rules. No provider account required.</p>
</fieldset>
</template>
<script setup lang="ts">
import InputText from 'primevue/inputtext'
import SshSettings from './SshSettings.vue'
import Button from 'primevue/button'
import {computed} from 'vue'
import {IconCloud,IconServer} from '@tabler/icons-vue'
import {endpoints,loopback,valid_endpoint,request_url} from '../../../shared-types/endpoints'
import {providers,type Model} from '../../../shared-types/models'
const m=defineModel<Model>({required:true})
const props=defineProps<{title:string;disabled:boolean;saved:boolean;profile?:string}>()
const stage=computed(()=>props.title.includes('Model 0')?'boundaries':'annotate')
const emit=defineEmits<{save:[]}>()
const endpoint=computed(()=>valid_endpoint(m.value.url))
const destination=computed(()=>request_url(m.value,stage.value).href)

/** Clear both the pending credential and its saved indicator before change bubbles to autosave. */
function useConversation():void{edit_url(new URL("/jobs",endpoint.value?.href??endpoints.legacy).href);emit("save")}
function edit_url(value:string|undefined):void{
    const url=value?.trim()??''
    if(url===m.value.url)return
    const parsed=valid_endpoint(url)
    Object.assign(m.value,{url,local:!!parsed&&loopback(parsed),key:'',hasKey:false})
}
function choose(event:Event):void{
    const provider=(event.target as HTMLSelectElement).value as Model['provider']
    if(provider===m.value.provider)return
    edit_url(endpoints[provider])
    if(provider==='ssh')m.value.ssh={host:'',user:'',port:22,auth:'agent',engine:'ollama'}
    else delete m.value.ssh
    Object.assign(m.value,{provider,key:'',hasKey:false,raw:false,local:loopback(new URL(endpoints[provider]))})
}
function reset_url():void{
    edit_url(endpoints[m.value.provider])
    emit('save')
}
const labels={rules:'Local rules',llamacpp:'llama.cpp',ollama:'Ollama',openai:'OpenAI compatible',cloudtemple:'Cloud Temple',legacy:'Legacy hosted pipeline',ssh:'SSH'}
const numbers=[['context','Context tokens',1],['output','Answer tokens',1],['thinking','Thinking tokens',0],['temperature','Temperature',0],['threads','Threads',1],['timeout','Timeout in seconds',1],['attempts','Request attempts',1]] as const
</script>
<style scoped>
fieldset{min-width:0;margin:0}
.location{display:inline-flex;align-items:center;gap:.35rem;color:var(--pass);background:var(--bg);border-radius:1rem;padding:.2rem .65rem;font-size:.85rem}
.remote{color:var(--action)}
.destination{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem;background:var(--bg);padding:.65rem .8rem;border-radius:.5rem}
.destination code{font: .85rem/1.5 var(--mono);overflow-wrap:anywhere;flex:1 1 15rem}
.destination b{color:var(--tool)}
</style>
