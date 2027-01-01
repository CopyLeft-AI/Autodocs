import {conversationRecording} from '../../shared-types/echo'
import {createInterface} from 'node:readline'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {resolve} from 'node:path'
import {existsSync} from 'node:fs'
import type {Job,Model,Stage,Trace} from '../../shared-types/models'
import type {Session} from '../../shared-types/records'
import {connection} from '../auth/inference-vault'
import {writeCast} from '../domain/cast'
import {requireThat} from '../domain/errors'
import {Scrubber} from '../domain/privacy'
import {local,selected,settings} from '../settings'
import {ProviderError} from './client'
import {conversation} from './conversation'
import {record_trace} from './retention'

type Event={type:'annotation';line:string}|{type:'result';result:unknown}|{type:'trace'}&Trace|
 {type:'progress';stage:string;current:number;total:number;detail:string}|{type:'error';retry:boolean;status?:number;reason?:string}

/** Keep an SSH lease alive for the entire scan, including the final goal pass. */
async function endpoint(m:Model,signal:AbortSignal,run:(model:Model)=>Promise<void>):Promise<void>{
 if(m.provider!=='ssh')return run(m)
 const {with_ssh}=await import('./ssh')
 const target=connection(m)
 return with_ssh(target,m.model,signal,url=>run({...m,url,provider:target.engine,key:undefined,ssh:undefined}))
}

function step(m:Model){
 let base_url=m.url.replace(/\/+$/,'').replace(/\/(?:api\/(?:chat|generate)|chat\/completions|completions)$/,'')
 if(['openai','cloudtemple'].includes(m.provider)&&new URL(base_url).pathname==='/')base_url+='/v1'
 return {backend:m.provider,model:m.model,base_url,api_key:m.key??'',timeout_seconds:m.timeout,
    max_tokens:m.output,num_thread:m.threads,max_attempts:m.attempts,request_retries:m.attempts-1,
    reasoning_effort:m.effort,thinking_tokens:m.thinking}
}

/** Credentials travel over stdin only. The scheduler owns retries, authorization and retention. */
export async function runConversation(j:Job,s:Session,signal:AbortSignal,check:()=>void,update:()=>void){
 const cfg=settings(),scrub=new Scrubber(cfg.terms)
 function choose(stage:Stage):Model{
    const profile=selected(cfg,stage,stage==='boundaries'?j.options.boundaryProfile:j.options.annotateProfile)
    const m=j.config[stage]
    requireThat(profile.provider===m.provider&&profile.url===m.url&&[profile.model,...profile.alternatives].includes(m.model),'Provider changed. Start a new analysis.')
    requireThat(!['legacy','rules'].includes(m.provider),'Choose two inference models for conversation analysis')
    requireThat(local(profile)||cfg.allowCloud&&s.allowCloud,'Remote permission was withdrawn',403)
    return {...profile,model:m.model}
 }
 const first=choose('boundaries'),second=choose('annotate')
 const python=process.env.AUTODOCS_PYTHON||(existsSync('ml-service/.venv/bin/python')?resolve('ml-service/.venv/bin/python'):'python3')
 await endpoint(first,signal,a=>endpoint(second,signal,async b=>{
    check()
    const worker=spawn(python,['-B',resolve('ml-service/studio.py')],{stdio:['pipe','pipe','ignore'],env:{
        PATH:process.env.PATH,TMPDIR:process.env.TMPDIR,LANG:'C.UTF-8',AUTODOCS_CONTEXT_TOKENS:String(Math.min(a.context,b.context)),
        AUTODOCS_SLOT_CACHE:process.env.AUTODOCS_SLOT_CACHE,AUTODOCS_SHARED_TERMINAL_PREFIX:cfg.sharedPrefix?'1':'0'
    }})
    const done=once(worker,'close').catch(()=>[-1])
    const stop=()=>{worker.kill('SIGTERM')}
    signal.addEventListener('abort',stop,{once:true})
    worker.stdin.on('error',stop)
    const lines=createInterface({input:worker.stdout})
    const content:string[]=[]
    let final=false,last=0
    try{
        worker.stdin.end(JSON.stringify({steps:{boundaries:step(a),annotate:step(b)},content:writeCast(conversationRecording(s.recording),s.title),
            options:{allowThinking:j.options.allowThinking,summaryWordLimit:j.options.summaryWordLimit}}))
        for await(const line of lines){
            check()
            const event:Event=JSON.parse(line)
            if(event.type==='error')throw new ProviderError('Conversation service: '+(event.status||event.reason||'connection failed'),event.retry)
            if(event.type==='trace'){
                const {type,...trace}=event
                trace.index??=j.written
                trace.elapsed=Math.max(0,Date.now()-Date.parse(trace.at))
                record_trace(j,trace,cfg.terms,settings().keepTraces)
            }
            if(event.type==='progress'){
                if(event.stage==='boundaries'){j.scanned=event.current;j.total=event.total}
                if(event.stage==='annotate'){j.events=event.total;j.written=event.current}
                j.current=event.detail
            }
            if(event.type==='annotation'){
                content.push(event.line)
                if(Date.now()>last+500){
                    j.preview=conversation({content},s,b.model,scrub)
                    last=Date.now()
                }
            }
            if(event.type==='result'){
                j.preview=conversation(event.result,s,b.model,scrub)
                for(const n of j.preview)n.job=j.id
                j.scanned=j.total;j.written=j.events=j.preview.length
                final=true
            }
            update()
        }
        check()
        requireThat((await done)[0]===0&&final,'Conversation worker unavailable. Install ml-service/requirements.txt and set AUTODOCS_PYTHON.')
    }finally{
        signal.removeEventListener('abort',stop)
        if(!final)stop()
        lines.close()
        await done
    }
 }))
}
