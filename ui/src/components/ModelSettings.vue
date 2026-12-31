<template>
<fieldset class="sheet stack" :disabled="disabled">
 <h3>{{title}}</h3>
 <label>Inference source<select v-model="m.provider"><option v-for="name of providers" :key="name" :value="name">{{labels[name]}}</option></select></label>
 <template v-if="m.provider!=='rules'">
    <label>Endpoint URL<InputText type="url" v-model="m.url" placeholder="https://…/v1/chat/completions"/></label>
    <label>Model<InputText v-model="m.model"/></label>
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
    <label>Provider key<input type="password" :placeholder="m.hasKey?'Stored · leave unchanged':'Optional'" autocomplete="off" @change="m.key=($event.target as HTMLInputElement).value"></label>
    <label><input type="checkbox" v-model="m.local">Run locally on this server</label>
    <small>Only loopback addresses can be treated as local. Changing the endpoint clears the old key.</small>
    <div class="grid"><label v-for="f of numbers" :key="f[0]">{{f[1]}}<input type="number" v-model.number="m[f[0]]" :min="f[2]" :step="f[0]==='temperature'?0.1:1"/></label></div>
    <label>Ollama reasoning effort<select v-model="m.effort"><option>low</option><option>medium</option><option>high</option></select></label>
 </template>
 <p v-else class="muted">Uses the recording and local rules. No provider account required.</p>
</fieldset>
</template>
<script setup lang="ts">
import InputText from 'primevue/inputtext'
import {providers,type Model} from '../../../shared-types/models'
const m=defineModel<Model>({required:true})
defineProps<{title:string;disabled:boolean}>()
const labels={rules:'Local rules',llamacpp:'llama.cpp',ollama:'Ollama',openai:'OpenAI compatible',cloudtemple:'Cloud Temple',legacy:'Legacy hosted pipeline'}
const numbers=[['context','Context tokens',1],['output','Answer tokens',1],['thinking','Thinking tokens',0],['temperature','Temperature',0],['threads','Threads',1],['timeout','Timeout in seconds',1],['attempts','Request attempts',1]] as const
</script>
<style scoped>fieldset{min-width:0;margin:0}</style>
