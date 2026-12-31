import {defineStore} from 'pinia'
import {ref,computed} from 'vue'
import type {Person,Summary} from '../../../shared-types/records'
import type {Job} from '../../../shared-types/models'
import {api,ServiceError} from '../services/api'
import {notify} from '../services/status'
export const useWorkspace=defineStore('workspace',()=>{
    const user=ref<Person>(),ready=ref(false),items=ref<Summary[]>([]),jobs=ref<Job[]>([])
    const active=computed(()=>jobs.value.filter(j=>['queued','running','waiting'].includes(j.state)))
    async function init(){
        try{user.value=await api.me()}catch(e){if(!(e instanceof ServiceError&&e.status===401))notify(e)}
        finally{ready.value=true}
    }
    async function refresh(){
        const id=user.value?.id
        if(!id)return
        const [sessions,tasks]=await Promise.all([api.list(),api.jobs()])
        if(id===user.value?.id){items.value=sessions;jobs.value=tasks}
    }
    async function logout(){await api.logout();user.value=undefined;items.value=[];jobs.value=[]}
    return {user,ready,items,jobs,active,init,refresh,logout}
})
