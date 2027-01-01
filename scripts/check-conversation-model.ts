import {strict as assert} from 'node:assert'
import {server,signup,client,type Data} from '../src/test/workspace-fixture'
import type {Settings} from '../shared-types/models'
import type {Session} from '../shared-types/records'
const url=process.env.DUMMY_CONVERSATION_URL!
assert.equal(new URL(url).hostname,'127.0.0.1')
const stop=await server()
try{
 const user=await signup('conversation')
 const account=client(user.token)
 const cfg=await account.get<Settings>('/settings')
 cfg.promptStyle='conversation'
 cfg.keepTraces=true
 cfg.maxRetries=0
 for(const stage of ['boundaries','annotate'] as const)Object.assign(cfg[stage],{provider:'llamacpp',url,model:stage,local:true,raw:false})
 await account.send('/settings',cfg,200,'PUT')
 const cast=[{version:2,width:80,height:24},[0,'o','$ '],[1,'i','pwd\r'],[1.1,'o','pwd\r\n/work\r\n$ '],[2,'i','ls\r'],[2.2,'o','ls\r\na\r\n$ ']].map(v=>JSON.stringify(v)).join('\n')
 const path='/sessions/'+(await account.send<Data>('/sessions',{cast},201)).id
 const {id}=await account.send<Data>(path+'/analysis',{},202)
 const {wait_for_job}=await import('../src/analysis/jobs')
 const result=await wait_for_job(id,user.user,AbortSignal.timeout(30000))
 assert.equal(result.state,'complete',result.error)
 const {notes}=await account.get<Session>(path)
 assert(notes.some(n=>n.goal&&n.result==='success'))
 assert(notes.some(n=>n.parent&&n.tool))
 assert(result.traces.length>0)
 console.log(JSON.stringify({type:'result',notes:notes.length,traces:result.traces.length,provider:'dummy llama.cpp'}))
}finally{stop()}
