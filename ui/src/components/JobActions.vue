<template><div class="actions">
 <Button v-for="action in choices" :key="action" :disabled="busy" @click="run(action)" :class="{danger:action==='delete'}">{{action[0].toUpperCase()+action.slice(1)}}</Button>
</div></template>
<script setup lang="ts">
import {computed,ref} from 'vue'
import {useRouter} from 'vue-router'
import Button from 'primevue/button'
import {api} from '../services/api'
import type {Job} from '../../../shared-types/models'
const props=defineProps<{job:Job}>(),emit=defineEmits<{refresh:[]}>(),router=useRouter(),busy=ref(false)
const choices=computed(()=>props.job.state==='complete'?['delete']:props.job.state==='paused'?['resume','cancel']:['failed','cancelled'].includes(props.job.state)?['restart','delete']:['pause','cancel'])
async function run(action:string){
 if(action==='delete'&&!confirm('Delete this job and its model traces? Saved annotations will remain.'))return
 busy.value=true
 try{
    await api.control(props.job,action)
    if(action==='delete')await router.push('/jobs')
    else emit('refresh')
 }finally{busy.value=false}
}
</script>
