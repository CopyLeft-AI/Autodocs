<template>
 <section class="split" v-if="directory">
    <div class="stack">
        <h2>Sign-in providers</h2>
        <p>Register the callback below with your provider. Keep a working administrator login while you check a new connection.</p>
        <p v-if="!directory.canWrite" class="action">To edit providers, set SSO_SECRET_KEY on the server to 32 random bytes encoded as base64.</p>
        <button v-for="p in list" :key="p.id" @click="choose(p.id)" class="between" :class="{active:p.id===form.id}">
            {{p.name}}<small>{{p.enabled?'Enabled':'Off'}} {{p.managed?'· From server environment':''}}</small>
        </button>
    </div>
    <form class="sheet stack" @submit.prevent="save">
        <h3>{{form.name}}</h3>
        <label>Callback address<input readonly :value="directory.origin+'/api/sso/'+form.id+'/callback'" @focus="($event.target as HTMLInputElement).select()"></label>
        <fieldset :disabled="!directory.canWrite||form.managed||busy" class="stack">
            <label>Sign-in button name<InputText v-model="form.name" required/></label>
            <label v-if="!['github','discord'].includes(form.id)">Issuer URL<InputText v-model="form.issuer" type="url" required/></label>
            <label>Client ID<InputText v-model="form.clientId" required/></label>
            <label>Client secret<input type="password" :placeholder="form.hasSecret?'Already stored':'Required'" autocomplete="new-password" v-model="secret"></label>
            <small>A different issuer or client requires a new secret.</small>
            <label>Allowed email domains, separated by commas<input v-model="domains" placeholder="Leave blank to allow all domains"></label>
            <label><input type="checkbox" v-model="form.allowNew">Allow new accounts</label>
            <label><input type="checkbox" v-model="form.linkExisting">Link verified email to a matching non-administrator account</label>
            <label v-if="!['github','discord'].includes(form.id)"><input type="checkbox" v-model="form.trustEmail">Trust this issuer when it omits email verification status</label>
            <label><input type="checkbox" v-model="form.enabled">Show on the sign-in page</label>
            <Button class="primary" type="submit" label="Apply identity policy"/>
        </fieldset>
        <small v-if="form.changed">Changed by {{form.editor}} on {{form.changed.slice(0,19).replace('T',' ')}} UTC</small>
        <p role="status">{{status}}</p>
    </form>
 </section>
</template>
<script setup lang="ts">
// External
import {ref,computed,onMounted} from 'vue'
import InputText from 'primevue/inputtext'
import Button from 'primevue/button'
// Ours
import {choices,type IdentityPolicy,type DirectorySettings} from '../../../shared-types/providers'
import {api} from '../services/api'
const directory=ref<DirectorySettings>(),secret=ref(''),domains=ref(''),status=ref(''),busy=ref(false)
const presets=choices.map(p=>({...p,clientId:'',domains:[],allowNew:true,enabled:false,trustEmail:false,linkExisting:false}))
const form=ref<IdentityPolicy>({...presets[0]})
const list=computed(()=>[...new Map<string,IdentityPolicy>([...presets,...directory.value?.providers??[]].map(p=>[p.id,p])).values()])
/** Reset credential input when changing providers. */
function choose(id:string):void{
    const next=list.value.find(p=>p.id===id)
    if(!next)return
    form.value={...next}
    domains.value=next.domains.join(', ')
    secret.value=status.value=''
}
/** Sign-in changes are applied together to avoid a partially configured login method. */
async function save():Promise<void>{
    busy.value=true
    try{
        const id=form.value.id
        const update={...form.value,domains:domains.value.split(',').map(d=>d.trim()).filter(Boolean),secret:secret.value||undefined}
        directory.value=await api.provider_save(update)
        choose(id)
        status.value='Saved'
    }finally{busy.value=false}
}
onMounted(async()=>{directory.value=await api.providers_admin();choose(choices[0].id)})
</script>
<style scoped>fieldset{border:0;min-width:0;margin:0;padding:0}.split>*{min-width:0}.between{justify-content:space-between}</style>
