<template>
<div class="app">
    <div v-if="notice" class="notice" :class="{danger:problem}" role="alert">{{notice}} <button aria-label="Dismiss" @click="notice=''"><IconX/></button></div>
    <div v-if="!ws.ready" class="center">Opening workspace…</div>
    <Login v-else-if="!ws.user&&!guest" />
    <template v-else>
        <header class="top">
            <RouterLink class="logo" to="/"><img src="/mark.svg" alt="" width="34">AutoDocs</RouterLink>
            <template v-if="ws.user">
                <nav><RouterLink to="/">Library</RouterLink><RouterLink to="/reviews">Reviews</RouterLink><RouterLink to="/guides">Guides</RouterLink></nav>
                <form role="search" @submit.prevent="find"><IconSearch/><InputText ref="finder" v-model="query" aria-label="Search" placeholder="Search sessions, errors and guides"/><kbd>Ctrl K</kbd></form>
                <RouterLink to="/jobs"><IconActivity/>Jobs <b v-if="ws.active.length">{{ws.active.length}}</b></RouterLink>
                <RouterLink to="/settings" title="Settings and account"><IconSettings/><span>{{ws.user.name}}</span></RouterLink>
            </template>
            <strong v-else>Guest</strong>
        </header>
        <ErrorBoundary :key="route.fullPath"><RouterView /></ErrorBoundary>
    </template>
</div>
</template>
<script setup lang="ts">
import {computed,onMounted,onUnmounted,ref,watch} from 'vue'
import {useRoute,useRouter} from 'vue-router'
import {IconX,IconSearch,IconActivity,IconSettings} from '@tabler/icons-vue'
import InputText from 'primevue/inputtext'
import {notice,problem,notify} from './services/status'
import {useWorkspace} from './stores/workspace'
import Login from './pages/Login.vue'
import ErrorBoundary from './components/ErrorBoundary.vue'
const route=useRoute(),router=useRouter(),ws=useWorkspace(),query=ref(''),finder=ref()
const guest=computed(()=>['/join/','/answer/','/read/','/excerpt/'].some(prefix=>route.path.startsWith(prefix)))
const find=()=>router.push({path:'/search',query:{q:query.value}})
function shortcuts(e:KeyboardEvent){
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){e.preventDefault();finder.value?.$el.focus()}
}
let interval:number
watch(()=>ws.user?.id,()=>ws.refresh().catch(notify))
onMounted(()=>{
    void ws.init()
    window.addEventListener('keydown',shortcuts)
    interval=window.setInterval(()=>{if(ws.user&&!document.hidden)void ws.refresh().catch(notify)},5000)
})
onUnmounted(()=>{clearInterval(interval);window.removeEventListener('keydown',shortcuts)})
</script>
