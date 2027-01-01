import {conversationRecording} from '../../shared-types/echo'
import {setTimeout as wait} from 'node:timers/promises'
import type {Note,Session} from '../../shared-types/records'
import type {Model,RunOptions} from '../../shared-types/models'
import {writeCast} from '../domain/cast'
import type {Scrubber} from '../domain/privacy'
import {requireThat,uuid} from '../domain/errors'
import {delay,ProviderError} from './client'
import {conversation} from './conversation'

interface Progress {status:string;partialAnnotations?:string[];percent:number;etaSeconds?:number;result?:unknown}
interface Listener {options:RunOptions;progress:(notes:Note[],percent:number,eta?:number)=>void}

/** Support both synchronous hosts and the bundled service's durable jobs endpoint. */
export async function hosted(s:Session,m:Model,signal:AbortSignal,scrub:Scrubber,listener?:Listener):Promise<Note[]>{
    const body={title:s.title,content:writeCast(m.url.replace(/\/+$/,'').endsWith('/jobs')?conversationRecording(s.recording):s.recording,s.title)}
    const url=m.url.replace(/\/+$/,'')
    const headers={'Content-Type':'application/json',...(m.key?{Authorization:'Bearer '+m.key}:{})}
    async function request(target:string,method:string,data?:unknown,cleanup=false){
        const timeout=AbortSignal.timeout(cleanup?5000:m.timeout*1000)
        const res=await fetch(target,{method,headers,redirect:'error',body:JSON.stringify(data),
            signal:cleanup?timeout:AbortSignal.any([signal,timeout])})
        if(!res.ok)throw new ProviderError('Hosted service returned HTTP '+res.status,res.status===429||res.status>=500,delay(res.headers.get('retry-after')))
        return await res.json() as Progress
    }
    if(!url.endsWith('/jobs'))return conversation(await request(m.url,'POST',body),s,m.model,scrub)
    const jobId=uuid(),target=url+'/'+jobId
    const options=listener&&{allowThinking:listener.options.allowThinking,summaryWordLimit:listener.options.summaryWordLimit}
    let completed=false,count=0
    try{
        let state=await request(url,'POST',{...body,jobId,options,transient:true})
        while(state.status!=='completed'){
            requireThat(['queued','running','paused','waiting','retrying'].includes(state.status),'Conversation analysis '+state.status)
            if(listener&&state.partialAnnotations?.length&&state.partialAnnotations.length!==count){
                count=state.partialAnnotations.length
                listener.progress(conversation({content:state.partialAnnotations},s,m.model,scrub),state.percent,state.etaSeconds)
            }
            await wait(750,undefined,{signal})
            state=await request(target,'GET')
        }
        completed=true
        return conversation(state.result,s,m.model,scrub)
    }finally{
        if(!completed)await request(target+'/cancel','POST',undefined,true).catch(()=>undefined)
        await request(target,'DELETE',undefined,true).catch(()=>undefined)
    }
}
