<template>
<fieldset v-if="ssh" class="ssh-settings stack" :disabled="disabled">
    <legend><IconServer :size="17" aria-hidden="true"/> SSH connection</legend>
    <div class="grid address">
        <label>SSH host<InputText :model-value="ssh.host" placeholder="Host name or SSH alias" spellcheck="false" @update:model-value="edit_destination('host',$event?.trim()??'')"/></label>
        <label>SSH port<input type="number" min="1" max="65535" step="1" :value="ssh.port||''" @input="edit_port"/></label>
        <label>SSH user<InputText :model-value="ssh.user" spellcheck="false" @update:model-value="edit_destination('user',$event?.trim()??'')"/></label>
    </div>
    <label>SSH authentication
        <select :value="ssh.auth" @change="edit_destination('auth',($event.target as HTMLSelectElement).value as SshConfig['auth'])">
            <option value="agent">Use the server’s SSH configuration</option>
            <option value="password">Password</option>
            <option value="key">Private key</option>
        </select>
    </label>
    <small v-if="ssh.auth==='agent'">AutoDocs uses the SSH configuration, keys and agent available to the server process.</small>
    <label v-else-if="ssh.auth==='password'">SSH password
        <InputText v-model="ssh.secret" type="password" autocomplete="new-password" :placeholder="ssh.hasSecret?'Password saved':'Enter the SSH password'"/>
    </label>
    <label v-else>SSH private key
        <textarea v-model="ssh.secret" class="private-key" autocomplete="off" spellcheck="false" :placeholder="ssh.hasSecret?'Private key saved':'Paste the full private key, including its header and footer'"></textarea>
    </label>
    <small v-if="ssh.auth!=='agent'&&ssh.hasSecret">Leave the field blank to keep the saved credential.</small>
    <div class="grid">
        <label>Inference engine
            <select v-model="ssh.engine">
                <option value="llamacpp">llama.cpp</option>
                <option value="ollama">Ollama</option>
            </select>
        </label>
        <label v-if="ssh.engine==='llamacpp'">GGUF URL<InputText v-model.trim="ssh.gguf" type="url" spellcheck="false" placeholder="https://…/model.gguf"/></label>
        <label v-else>Ollama model<InputText v-model.trim="m.model" spellcheck="false" placeholder="Model name or tag"/></label>
    </div>
    <div v-if="!disabled" class="stack test-actions">
        <div class="actions">
            <Button type="button" :disabled="!can_connect||!!testing" @click="test('connection')">
                <IconServer aria-hidden="true"/>{{testing==='connection'?'Connecting…':'Test SSH connection'}}
            </Button>
            <Button type="button" :disabled="!can_infer||!!testing" @click="test('inference')">
                <IconTerminal2 aria-hidden="true"/>{{testing==='inference'?'Running inference…':'Test inference'}}
            </Button>
        </div>
        <small v-if="!saved">Save the settings to run a test.</small>
        <small v-else-if="!can_connect">Enter a host, a port from 1 to 65535, and any required credential.</small>
        <small v-else-if="!can_infer">Enter a model to test inference.</small>
        <small v-else>Test inference with the example command <code>pwd</code>.</small>
        <div role="status" :class="{result:feedback,bad:feedback?.failed}">
            <pre v-if="feedback">{{feedback.message}}</pre>
        </div>
    </div>
</fieldset>
</template>
<script setup lang="ts">
// External
import {computed,ref,watch} from 'vue'
import Button from 'primevue/button'
import InputText from 'primevue/inputtext'
import {IconServer,IconTerminal2} from '@tabler/icons-vue'
// Ours
import type {Model,SshConfig,Stage} from '../../../shared-types/models'
import {api} from '../services/api'

const m=defineModel<Model>({required:true})
const props=defineProps<{disabled:boolean;stage:Stage;profile?:string;saved:boolean}>()
const ssh=computed(()=>m.value.ssh)
const can_connect=computed(()=>{
    const config=ssh.value
    return !!(props.saved&&!props.disabled&&config?.host&&Number.isInteger(config.port)&&config.port>=1&&config.port<=65535&&
        (config.auth==='agent'||config.hasSecret||config.secret))
})
const can_infer=computed(()=>can_connect.value&&!!(ssh.value?.engine==='llamacpp'?ssh.value.gguf?.trim():m.value.model.trim()))
const testing=ref<'connection'|'inference'>()
const feedback=ref<{message:string;failed:boolean}>()
let settings_version=0

watch([m,()=>props.saved,()=>props.stage,()=>props.profile],()=>{
    settings_version++
    feedback.value=undefined
},{flush:'sync'})

/** A credential belongs to one host, port, user and authentication method. */
function edit_destination<K extends 'host'|'port'|'user'|'auth'>(field:K,value:SshConfig[K]):void{
    const config=ssh.value
    if(!config||config[field]===value)return
    config[field]=value
    config.secret=''
    config.hasSecret=false
}

/** Keep an empty port distinct from a saved port while the operator types. */
function edit_port(event:Event):void{
    const {valueAsNumber}=(event.target as HTMLInputElement)
    edit_destination('port',Number.isFinite(valueAsNumber)?valueAsNumber:0)
}

/** Run tests against saved settings and discard status from a superseded request. */
async function test(kind:'connection'|'inference'):Promise<void>{
    if(testing.value||!(kind==='connection'?can_connect.value:can_infer.value))return
    const version=settings_version
    const {stage,profile}=props
    testing.value=kind
    feedback.value=undefined
    try{
        if(kind==='connection'){
            const result=await api.trySsh(stage,profile)
            if(version===settings_version)feedback.value={message:result.message,failed:false}
        }else{
            const result=await api.sample(stage,profile)
            if(version===settings_version)feedback.value={message:result.model+' · '+result.answer,failed:false}
        }
    }catch(error){
        if(version===settings_version)feedback.value={message:error instanceof Error?error.message:'SSH test failed',failed:true}
    }finally{
        testing.value=undefined
    }
}
</script>
<style scoped>
.ssh-settings{margin:0;padding:14px;min-width:0;border:1px solid var(--line);border-radius:8px}
legend{padding:0 6px;font-weight:600}
legend svg{vertical-align:text-bottom;color:var(--tool)}
.address{grid-template-columns:minmax(0,2fr) minmax(5rem,1fr) minmax(0,1fr)}
.private-key{font-family:var(--mono)}
.test-actions{gap:7px}
.test-actions [role=status]:empty{position:absolute}
.result{padding:10px 12px;border-radius:6px;background:var(--bar)}
@media(max-width:700px){.address{grid-template-columns:1fr}}
</style>
