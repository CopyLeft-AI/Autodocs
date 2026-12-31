<template>
<main class="login">
 <section>
  <div class="logo"><img src="/mark.svg" width="38" alt="">AutoDocs</div>
  <h1>Keep the fix.<br>Remember why.</h1>
  <p>Turn terminal work into a guide your team can follow.</p>
  <div class="login-example"><code>$ nginx -t</code><code class="bad">invalid parameter "root"</code><code class="good">+ listen 8080 default_server;</code><code>configuration test successful</code><small>Example · One missing semicolon</small></div>
 </section>
 <form class="sheet stack" @submit.prevent="submit">
  <h2>{{create?'Create an account':'Sign in to AutoDocs'}}</h2>
  <a class="btn" v-for="p in providers" :key="p.id" :href="'/api/sso/'+p.id+'/start'">Continue with {{p.name}}</a>
  <label v-if="create">Display name<InputText v-model="name" required autocomplete="name"/></label>
  <label>Email<InputText v-model="email" type="email" required autocomplete="email"/></label>
  <label>Password<input v-model="password" type="password" :minlength="create?10:1" :autocomplete="create?'new-password':'current-password'" required><small v-if="create">At least 10 characters</small></label>
  <Button class="primary" type="submit" :loading="busy" :label="create?'Create account':'Sign in'"/>
  <Button type="button" class="link" @click="create=!create" :label="create?'I have an account':'Create an account'"/>
 </form>
</main>
</template>
<script setup lang="ts">
import {ref,onMounted} from 'vue'
import InputText from 'primevue/inputtext'
import Button from 'primevue/button'
import {useWorkspace} from '../stores/workspace'
import {api} from '../services/api'
const ws=useWorkspace(),create=ref(false),email=ref(''),name=ref(''),password=ref(''),busy=ref(false),providers=ref<Awaited<ReturnType<typeof api.providers>>>([])
onMounted(async()=>{providers.value=await api.providers()})
async function submit(){
 busy.value=true
 try{ws.user=(await api.auth(create.value,{name:name.value,email:email.value,password:password.value})).user}
 finally{busy.value=false;password.value=''}
}
</script>
