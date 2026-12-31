// External
import {strict as assert} from 'node:assert'
// Ours
import {server,signup,client,first,second} from '../src/test/workspace-fixture'
import type {Settings,Model,Job} from '../shared-types/models'

/** Run against the original test double from the old ML service. Never send a real credential. */
const url='http://127.0.0.1:48278'
interface Stats {requests:number;maxInFlight:number;model0:number;model1:number;models:Record<string,number>;lastAuthorization:string|null}
const close=await server()
try{
    const author=await signup('compatibility')
    const user=client(author.token)
    const config=await user.get<Settings>('/settings')
    const {wait_for_job}=await import('../src/analysis/jobs')
    const sessions:string[]=[]
    for(const cast of [first,second]){
        const source=await user.send<{id:string}>('/sessions',{title:'Example for protocol comparison',cast,separate:true},201)
        sessions.push('/sessions/'+source.id)
    }
    const providers:Model['provider'][]=['llamacpp','ollama','openai','cloudtemple']
    for(const provider of providers){
        const reset=await fetch(url+'/stats/reset',{method:'POST'})
        assert.ok(reset.ok)
        const chat=provider==='openai'||provider==='cloudtemple'
        const local_settings={provider,local:true,url:url+(chat?'/v1':''),key:chat?'synthetic-token':'',attempts:2}
        Object.assign(config.boundaries,local_settings,{model:'boundaries-'+provider,raw:!chat})
        Object.assign(config.annotate,local_settings,{model:'explanations-'+provider,raw:false})
        config.localRequests=3
        config.keepTraces=true
        await user.send('/settings',config,200,'PUT')
        const requests=await Promise.all(sessions.map(s=>user.send<{id:string}>(s+'/analysis',{allowThinking:true},202)))
        const jobs:Job[]=await Promise.all(requests.map(r=>wait_for_job(r.id,author.user,AbortSignal.timeout(90000))))
        const stats=await (await fetch(url+'/stats')).json() as Stats
        for(const job of jobs){
            assert.equal(job.state,'complete',job.error)
            assert.ok(job.written>=2)
            assert.equal(job.preview[0].text,'Dummy summary of event 0')
            assert.equal(job.preview[0].model,'explanations-'+provider)
            assert.ok(job.traces.some(t=>t.stage==='boundaries'&&t.prompt.includes('0 NEW')))
            assert.ok(job.traces.some(t=>t.stage==='annotate'&&t.prompt.includes('Dummy summary of event 0')))
            assert.ok(job.traces.some(t=>t.reasoning.includes('Dummy reasoning')))
        }
        assert.ok(stats.model0>0&&stats.model1>0)
        assert.ok(stats.maxInFlight>=2&&stats.maxInFlight<=3)
        if(chat)assert.equal(stats.lastAuthorization,'Bearer synthetic-token')
        console.log(JSON.stringify({type:'result',provider,fixture:'Upstream dummy_inference.py',scanned:stats.model0,described:stats.model1,peak:stats.maxInFlight}))
    }
}finally{close()}
