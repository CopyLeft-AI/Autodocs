import fs from 'node:fs'
import path from 'node:path'
import {z} from 'zod'
import type {Settings,Model,Stage} from '../shared-types/models'
import {providers} from '../shared-types/models'
import {home} from './store'
import {requireThat,uuid} from './domain/errors'

export const port=Number(process.env.PORT??4178)
export const origin=new URL(process.env.AUTODOCS_URL || 'http://127.0.0.1:'+port).origin
export const configPath=path.resolve(process.env.AUTODOCS_CONFIG_FILE||path.join(home,'config.json'))
const previousPath=path.join(home,'previous-settings.json')
const positive=(n:number)=>z.number().int().min(1).max(n)
const model=z.object({
    revision:z.string().max(512).optional(), raw:z.boolean().default(false),
    inputPrice:z.number().min(0).optional(),outputPrice:z.number().min(0).optional(),
    provider:z.enum(providers), url:z.string().url(),model:z.string().min(1).max(256),
    alternatives:z.array(z.string().min(1).max(256)).max(100),key:z.string().max(8000).optional(),
    context:positive(2000000),output:positive(262144),thinking:z.number().int().min(0).max(262144),effort:z.enum(['low','medium','high']),
    temperature:z.number().min(0).max(2),threads:positive(512),timeout:positive(3600),attempts:positive(12),local:z.boolean()
})
const schema=z.object({
    localRequests:positive(32).default(2),
    profiles:z.array(z.object({id:z.string().uuid(),stage:z.enum(['boundaries','annotate']),name:z.string().trim().min(1).max(80),model})).max(80).default([]),
    traceHours:positive(720).default(24),summaryWordLimit:positive(500).default(65),
    boundaries:model,annotate:model,concurrency:positive(32),requests:positive(64),maxRetries:z.number().int().min(0).max(12),
    sharedPrefix:z.boolean(),terms:z.array(z.string().min(1).max(256)).max(200),allowCloud:z.boolean(),keepTraces:z.boolean(),allowOriginal:z.boolean()
})
const defaults=(name:string,output:number,thinking:number):Model=>({provider:'rules',model:name,url:'http://127.0.0.1:8080/v1/chat/completions',alternatives:[],context:8192,output,thinking,temperature:0,threads:4,timeout:120,attempts:3,local:true,effort:'low'})
const old_model=z.object({
    backend:z.enum(providers).optional(),model:z.string().optional(),baseUrl:z.string().optional(),
    apiKey:z.string().optional(),maxTokens:z.number().optional(),timeoutSeconds:z.number().optional(),
    numThread:z.number().optional(),maxAttempts:z.number().optional(),reasoningEffort:z.enum(['low','medium','high']).optional(),
    summaryWordLimit:z.number().optional(),contextSize:z.number().optional(),temperature:z.number().optional()
})
const old_file=z.object({
    steps:z.object({boundaries:old_model.optional(),annotate:old_model.optional()}).optional(),
    processing:z.object({maxConcurrentJobs:z.number().optional(),remoteApiConcurrency:z.number().optional(),inferenceLocation:z.string().optional()}).optional()
})
/** Translate the original service's two independent provider configurations in memory. */
function environment_model(boundary:boolean,stored?:z.infer<typeof old_model>):Model{
    const env=process.env
    const provider=z.enum(providers).parse(stored?.backend??env.LLM_BACKEND??'rules')
    const model=stored?.model||(boundary?env.MODEL0_NAME:env.MODEL1_NAME)||(boundary?'model0':'gpt-oss:20b')
    const preset=defaults(model,boundary?32:Number(env.MAX_NEW_TOKENS||2000),boundary?500:800)
    const remote=provider==='openai'||provider==='cloudtemple'
    const endpoints={
        rules:preset.url,legacy:env.AUTODOCS_LEGACY_URL||'http://127.0.0.1:8000/',
        llamacpp:env.LLAMACPP_BASE_URL||'http://127.0.0.1:8080',ollama:env.OLLAMA_URL||'http://127.0.0.1:11434',
        cloudtemple:env.CLOUDTEMPLE_BASE_URL||'https://api.ai.cloud-temple.com/v1',
        openai:env.OPENAI_BASE_URL||'https://api.openai.com/v1'
    }
    const url=stored?.baseUrl||endpoints[provider]
    const key=stored?.apiKey||(provider==='cloudtemple'?env.CLOUDTEMPLE_API_KEY:provider==='openai'?env.OPENAI_API_KEY:undefined)
    return {...preset,provider,model,url,key,raw:boundary&&['ollama','llamacpp'].includes(provider),
        local:!remote||['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname),
        context:stored?.contextSize??Number(env.AUTODOCS_CONTEXT_TOKENS||8192),output:stored?.maxTokens??preset.output,
        threads:stored?.numThread??Number(env.OLLAMA_NUM_THREAD||4),temperature:stored?.temperature??0,
        effort:stored?.reasoningEffort??z.enum(['low','medium','high']).parse(env.MODEL1_REASONING_EFFORT||'low'),
        attempts:stored?.maxAttempts??Number(env.CLOUDTEMPLE_MAX_ATTEMPTS||3),
        timeout:stored?.timeoutSeconds??Number(env[boundary?'CLOUDTEMPLE_MODEL0_TIMEOUT_SECONDS':'CLOUDTEMPLE_MODEL1_TIMEOUT_SECONDS']||preset.timeout)}
}
/** Stored values win over the matching legacy variables. No cloud calls are implicitly enabled. */
export function settings():Settings{
    const config=read_config()
    if(process.env.AUTODOCS_STRICT==='1'){
        config.allowOriginal=false
        config.allowCloud=false
        config.keepTraces=false
    }
    return config
}
/** Settings file translation is independent of non-overridable deployment policy. */
function read_config():Settings{
    const file=fs.existsSync(configPath)?JSON.parse(fs.readFileSync(configPath,'utf8')):undefined
    if(file?.boundaries||file?.annotate)return schema.parse(file)
    const old=old_file.parse(file??{})
    const boundaries=environment_model(true,old.steps?.boundaries)
    const annotate=environment_model(false,old.steps?.annotate)
    if((old.processing?.inferenceLocation??process.env.AUTODOCS_INFERENCE_LOCATION)==='remote')boundaries.local=annotate.local=false
    return schema.parse({boundaries,annotate,concurrency:old.processing?.maxConcurrentJobs??Number(process.env.AUTODOCS_MAX_CONCURRENT_JOBS||3),
        requests:old.processing?.remoteApiConcurrency??Number(process.env.AUTODOCS_REMOTE_API_CONCURRENCY||8),
        summaryWordLimit:old.steps?.annotate?.summaryWordLimit??Number(process.env.SUMMARY_WORD_LIMIT||65),
        maxRetries:3,sharedPrefix:false,terms:[],allowCloud:false,keepTraces:false,allowOriginal:true})
}
export function local(m:Model):boolean{
    return m.provider==='rules'||(m.local&&['localhost','127.0.0.1','[::1]'].includes(new URL(m.url).hostname))
}
/** Resolve a saved profile by stage and stable ID. A removed provider must never fall back silently. */
export function selected(cfg:Settings,stage:Stage,id?:string):Model{
    if(!id)return cfg[stage]
    const match=cfg.profiles?.find(v=>v.stage===stage&&v.id===id)
    requireThat(match,'The chosen provider is no longer available',409)
    return match.model
}
/** Public settings snapshots never contain access keys or private detection terms. */
export function visible(c:Settings,operator=false):Settings{
    const v=structuredClone(c)
    for(const m of [v.boundaries,v.annotate,...(v.profiles??[]).map(p=>p.model)]){
        m.local=local(m)
        m.hasKey=!!m.key
        delete m.key
        if(!operator)m.url=''
    }
    if(!operator)v.terms=[]
    return v
}
export function configure(input:unknown):Settings{
    const previous=settings(),c=schema.parse(input)
    if(process.env.AUTODOCS_STRICT==='1')requireThat(!c.allowOriginal&&!c.keepTraces&&!c.allowCloud,'Strict deployment policy prohibits originals, inference traces and remote calls.',403)
    requireThat(new Set(c.profiles.map(p=>p.id)).size===c.profiles.length,'Profile IDs must be unique')
    function validate(m:Model,old?:Model):void{
        const url=new URL(m.url)
        requireThat(!url.username&&!url.password&&!url.search&&!url.hash,'Use a provider URL without credentials or query parameters')
        m.local=local(m)
        requireThat(url.protocol==='https:'||(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)),'Remote providers require HTTPS')
        requireThat(m.context>m.output+256,'Increase context or reduce the response limit')
        if(m.key===undefined&&old&&m.url===old.url&&m.provider===old.provider)m.key=old.key
    }
    for(const stage of ['boundaries','annotate'] as const)validate(c[stage],previous[stage])
    for(const item of c.profiles)validate(item.model,previous.profiles?.find(p=>p.id===item.id&&p.stage===item.stage)?.model)
    const tmp=configPath+'.'+uuid()
    const history=previousPath+'.'+uuid()
    fs.writeFileSync(history,JSON.stringify(visible(previous,true),null,2),{mode:0o600,flag:'wx'})
    fs.renameSync(history,previousPath)
    fs.writeFileSync(tmp,JSON.stringify(c,null,2),{mode:0o600,flag:'wx'})
    fs.renameSync(tmp,configPath)
    return visible(c,true)
}
/** Roll back non-secret settings. Credentials stay bound to the same endpoint. */
export function undo_settings():Settings{
    requireThat(fs.existsSync(previousPath),'No previous settings available',409)
    return configure(JSON.parse(fs.readFileSync(previousPath,'utf8')))
}
