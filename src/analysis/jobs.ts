import { all,db,get,readSession,rights,save,for_update } from '../store'
import {z} from 'zod'
import type {Job,RunOptions,Settings,Stage,Trace} from '../../shared-types/models'
import type {Note,Step,Person} from '../../shared-types/records'
import {now,requireThat,uuid,concise} from '../domain/errors'
import {annotation,object,parseJson,writeCast} from '../domain/cast'
import {attachLayer,ruleNote} from '../domain/review'
import {Scrubber,plain} from '../domain/privacy'
import {local,settings,visible,selected} from '../settings'
import {Capacity,EventSignal} from './capacity'
import {prompt,version} from './prompts'
import {expire,record_trace,discard} from './retention'
import {runConversation} from './studio-worker'
import {hosted} from './legacy'
import {infer,ProviderError} from './client'

interface Work extends Job {
    decisions:boolean[];instructions:string[];current:string;person:string;ownerName:string
}
interface Stored {data:string}
const running=new Map<string,AbortController>()
const snapshots=new Map<string,Work>()
const listeners=new Map<string,Set<()=>void>>()
/** Synchronous compatibility clients wait for notifications, without polling the database. */
export function wait_for_job(id:string,p:Person,signal:AbortSignal):Promise<Job>{
    return new Promise((resolve,reject)=>{
        const group=listeners.get(id)??new Set()
        const cleanup=()=>{
            group.delete(check_state)
            if(!group.size)listeners.delete(id)
            signal.removeEventListener('abort',cancel)
        }
        const cancel=()=>{cleanup();reject(new Error('Client disconnected'))}
        const check_state=()=>{
            try{
                const job=jobs(p,id)[0]
                if(!job){cleanup();reject(new Error('No job'));return}
                if(['complete','failed','cancelled','paused'].includes(job.state)){
                    cleanup();resolve(job)
                }
            }catch(error){cleanup();reject(error)}
        }
        group.add(check_state)
        listeners.set(id,group)
        signal.addEventListener('abort',cancel,{once:true})
        if(signal.aborted)cancel()
        else check_state()
    })
}
const remote_slots=new Capacity(1),local_slots=new Capacity(1)
/** Show queue capacity without exposing any other owner's titles, prompts or models. */
export function diagnostics():import('../../shared-types/models').Diagnostics{
    const cfg=settings()
    const row=get<{n:number}>("SELECT count(*) n FROM jobs WHERE json_extract(data,'$.state') IN ('queued','waiting')")
    return {
        recordings:{active:running.size,waiting:row?.n??0,limit:cfg.concurrency},
        local:{...local_slots.summary(),limit:cfg.localRequests??2},
        remote:{...remote_slots.summary(),limit:cfg.requests},
        boundaries:cfg.boundaries.provider,descriptions:cfg.annotate.provider,
        whisper:!!process.env.AUTODOCS_WHISPER,embeddings:!!(process.env.AUTODOCS_EMBED_URL&&process.env.AUTODOCS_EMBED_MODEL),
        uptime:process.uptime()
    }
}
/** Keep waiting jobs interruptible. The settings file is authoritative on each dispatch. */
function slots(on_host:boolean,cfg:Settings):Capacity{
    const target=on_host?local_slots:remote_slots
    target.resize(on_host?cfg.localRequests??2:cfg.requests)
    return target
}
const pause=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms))
const state=(row:Stored):Work=>JSON.parse(row.data)
const existing=(id:string)=>get<Stored>('SELECT data FROM jobs WHERE id=?',id)
function persisted(j:Work):void{
    db.run('UPDATE jobs SET data=? WHERE id=?',[JSON.stringify(j),j.id])
    if(j.state!=='running')for(const notify of listeners.get(j.id)??[])queueMicrotask(notify)
}
const message=(j:Work,text:string)=>{j.log=[...j.log.slice(-199),now().slice(11,19)+' UTC  '+text]}
const options=z.object({promptStyle:z.enum(['trained','conversation']).optional(),boundaryProfile:z.string().uuid().optional(),annotateProfile:z.string().uuid().optional(),boundaryModel:z.string().optional(),annotateModel:z.string().optional(),summaryWordLimit:z.number().int().min(5).max(500).default(65),allowThinking:z.boolean().default(false),rules:z.boolean().default(false)})
export function jobs(p:Person,id?:string):Job[]{
    const rows=id?all<Stored>('SELECT data FROM jobs WHERE person=? AND id=?',p.id,id):all<Stored>('SELECT data FROM jobs WHERE person=? ORDER BY rowid DESC',p.id)
    return rows.map(state).filter(j=>rights(j.session,p.id)).map(stored=>{
        const j=snapshots.get(stored.id)??stored
        const {decisions,instructions,ownerName,person,current,...rest}=j
        return {...rest,config:visible(j.config,p.configure),traces:id?j.traces:[],preview:id?j.preview:[],log:id?j.log:j.log.slice(-2),current:id?current:''}
    })
}
export function start(session:string,p:Person,input:unknown):string{
    const s=readSession(session,p.id,'editor'),cfg=settings()
    const v=options.parse({summaryWordLimit:cfg.summaryWordLimit,...object(input)})
    requireThat(!s.live&&s.steps.length,'Finish recording or add terminal events first')
    if(!v.rules){
        cfg.boundaries={...selected(cfg,'boundaries',v.boundaryProfile)}
        cfg.annotate={...selected(cfg,'annotate',v.annotateProfile)}
    }
    cfg.profiles=[]
    const opt:RunOptions={...v,boundaryModel:v.rules?'Rules':v.boundaryModel||cfg.boundaries.model,annotateModel:v.rules?'Rules':v.annotateModel||cfg.annotate.model}
    for(const key of ['boundaries','annotate'] as const){
        const m=cfg[key]
        if(v.rules)m.provider='rules'
        const name=key==='boundaries'?opt.boundaryModel:opt.annotateModel
        requireThat(v.rules||[m.model,...m.alternatives].includes(name),'Choose a configured model')
        m.model=name
        requireThat(local(m)||(cfg.allowCloud&&s.allowCloud),'Remote processing requires workspace and recording consent',403)
    }
    if(!v.rules&&cfg.annotate.provider!=='legacy'&&(v.promptStyle??cfg.promptStyle)==='conversation'){
        requireThat(!['rules','legacy'].includes(cfg.boundaries.provider)&&cfg.annotate.provider!=='rules','Choose two models for conversation analysis')
        opt.promptStyle='conversation'
    }else opt.promptStyle='trained'
    const j:Work={id:uuid(),title:s.title,session,created:now(),person:p.id,ownerName:p.name,options:opt,config:visible(cfg,true),total:s.steps.length,state:'queued',scanned:0,written:0,events:0,retries:0,elapsed:0,eta:null,error:'',next:0,preview:[],traces:[],decisions:[],instructions:[],current:'',log:[],usage:{rss:0,cpu:0}}
    requireThat(cfg.boundaries.provider!=='legacy'||cfg.annotate.provider==='legacy','The hosted pipeline must be selected for descriptions')
    j.config.terms=[]
    delete j.config.boundaries.ssh
    delete j.config.annotate.ssh
    j.protocol=opt.promptStyle==='conversation'?'conversation':version
    j.sourceRevision=s.revision
    j.retention=cfg.keepTraces?'enabled':'off'
    message(j,'Queued by '+p.name)
    db.run('INSERT INTO jobs VALUES (?,?,?,?)',[j.id,p.id,session,JSON.stringify(j)])
    queueMicrotask(schedule)
    return j.id
}
function control(job:Work,action:string){
    if(action==='pause'||action==='cancel'){
        requireThat(!['complete','cancelled','failed'].includes(job.state),'Job already finished',409)
        job.state=action==='pause'?'paused':'cancelled';job.next=0
        running.get(job.id)?.abort()
    }else if(action==='resume'){
        requireThat(job.state==='paused'&&!running.has(job.id),'Wait for the current request to stop',409)
        job.state='queued'
    }else if(action==='restart'){
        requireThat(!running.has(job.id)&&['failed','cancelled','paused'].includes(job.state),'Stop the active analysis before restarting',409)
        Object.assign(job,{state:'queued',scanned:0,written:0,events:0,preview:[],decisions:[],instructions:[],current:'',next:0,retries:0,error:'',elapsed:0,eta:null})
    }else requireThat(false,'Unknown action')
    message(job,action);persisted(job);queueMicrotask(schedule)
}
export function operate(id:string,p:Person,action:string):void{
    const row=existing(id);requireThat(row,'Unknown job',404)
    const j=snapshots.get(id)??state(row)
    requireThat(j.person===p.id,'Unknown job',404)
    if(action==='forget'){
        for(const t of j.traces)discard(t)
        j.retention='cleared';persisted(j);return
    }
    if(action==='delete'){
        requireThat(!running.has(id)&&!['queued','waiting'].includes(j.state),'Cancel the job first',409)
        db.run('DELETE FROM jobs WHERE id=?',[id]);return
    }
    requireThat(['editor','owner'].includes(rights(j.session,p.id)??''),'No edit access',403)
    control(j,action)
}
export function interruptSession(id:string):void{
    for(const job of snapshots.values())if(job.session===id)running.get(job.id)?.abort()
    for(const job of all<{id:string}>('SELECT id FROM jobs WHERE session=?',id))
        for(const notify of listeners.get(job.id)??[])queueMicrotask(notify)
}
/** A stored preview can quote output that has since been marked private. */
export function forget_analysis(id:string):void{
    interruptSession(id)
    db.run('DELETE FROM jobs WHERE session=?',[id])
}
function check(j:Work,signal:AbortSignal):void{
    signal.throwIfAborted()
    requireThat(j.state==='running'&&['owner','editor'].includes(rights(j.session,j.person)??''),'Analysis no longer authorized',403)
}
function logTrace(j:Work,t:Trace,cfg:Settings):void{
    record_trace(j,t,cfg.terms,cfg.keepTraces)
}
async function request(j:Work,stage:Stage,blocks:Step[],signal:AbortSignal):Promise<string>{
    const m={...j.config[stage]},index=stage==='boundaries'?j.scanned:j.written
    const from=Math.max(0,index-Math.ceil(m.context/5))
    const history=stage==='boundaries'?j.decisions.slice(from).map((x,i)=>i+from+' '+(x?'NEW':'CURRENT')):j.instructions
    const query=prompt(stage,m,j.options,history,blocks,j.config.sharedPrefix,index)
    for(let attempt=1;;attempt++){
        check(j,signal)
        const cfg=settings()
        if(!local(m)){
            const s=readSession(j.session,j.person,'editor')
            requireThat(cfg.allowCloud&&s.allowCloud,'Remote permission was withdrawn',403)
        }
        const release=await slots(local(m),cfg).acquire(signal)
        const trace:Trace={stage,index,model:m.model,prompt:query,answer:'',reasoning:'',attempt,at:now(),elapsed:0,usage:{},settings:{context:m.context,temperature:m.temperature,output:m.output,thinking:j.options.allowThinking?m.thinking:0}}
        message(j,stage+' · '+(index+1)+' · '+m.model+' · attempt '+attempt)
        Object.assign(trace.settings!,{revision:m.revision,provider:m.provider,protocol:version,raw:m.raw,threads:m.threads,sharedPrefix:j.config.sharedPrefix})
        const time=Date.now()
        let wait=0
        try{
            check(j,signal)
            const latest=settings()
            const profile=selected(latest,stage,stage==='boundaries'?j.options.boundaryProfile:j.options.annotateProfile)
            requireThat(profile.url===m.url&&profile.provider===m.provider&&[profile.model,...profile.alternatives].includes(m.model),'Provider changed. Start a new analysis.')
            if(!local(m)||!local(profile))requireThat(latest.allowCloud&&readSession(j.session,j.person,'editor').allowCloud,'Remote permission was withdrawn',403)
            m.key=profile.key
            const scrub=new Scrubber(latest.terms)
            const value=await infer(m,stage,scrub.text(query),j.options,signal,x=>{j.current=scrub.text(x).slice(-4000)})
            Object.assign(trace,value)
            if(stage==='boundaries'&&!/^(NEW|CURRENT|OLD)[.!]?$/i.test(value.answer.trim()))throw new ProviderError('Expected NEW or CURRENT from the boundary model')
            if(stage==='annotate')j.current=''
            return value.answer
        }catch(e){
            if(signal.aborted)throw e
            trace.error=new Scrubber(cfg.terms).text(e instanceof Error?e.message:'Request failed')
            if(attempt>=m.attempts||!transient(e))throw e
            wait=Math.max(1000*2**Math.min(7,attempt-1),e instanceof ProviderError?e.delay:0)
            message(j,trace.error+' · retry in '+Math.ceil(wait/1000)+' s')
        }finally{
            release()
            trace.elapsed=Date.now()-time;logTrace(j,trace,settings())
        }
        await new Promise<void>(resolve=>{
            const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve()}
            const timer=setTimeout(done,Math.min(wait,2147483647))
            signal.addEventListener('abort',done,{once:true})
            if(signal.aborted)done()
        })
    }
}
/** Timeouts, temporary provider errors and lost connections can resume from a checkpoint. */
function transient(e:unknown):boolean{
    return e instanceof ProviderError?e.retry:e instanceof TypeError||(e instanceof Error&&e.name==='TimeoutError')
}
function parseNote(text:string,n:Note):Note{
    const clean=text.replace(/^\s*\x60\x60\x60(?:json)?|\x60\x60\x60\s*$/g,'').trim()
    if(!clean.startsWith('{'))return {...n,text:clean}
    const row=object(parseJson(clean))
    const textValue=concise(row.summary??row.annotation,20000)
    requireThat(textValue,'Description model returned no summary')
    return {...n,text:textValue,sourceDepth:Math.trunc(Number(row.depth)||0),depth:Math.max(0,Math.min(1000,Math.trunc(Number(row.depth)||0))),result:['failure','success','partial','unknown'].includes(String(row.result))?row.result as Note['result']:n.result,kind:row.mistake===true?'mistake':n.kind,reason:concise(row.reason),effect:concise(row.consequence)||n.effect,tool:concise(row.tool)||n.tool}
}
/** Two ordered consumers. Closing an event wakes the summarizer without waiting for later boundaries. */
async function pipeline(j:Work,parent:AbortSignal,steps:Step[],checkpoint:()=>void){
    const sibling=new AbortController()
    const signal=AbortSignal.any([parent,sibling.signal])
    const signal_event=new EventSignal()
    const events:Step[][]=[]
    let cursor:Step[]=[]
    function push(step:Step,split:boolean){
        if(cursor.length&&split){events.push(cursor);cursor=[];signal_event.send()}
        cursor.push(step)
    }
    for(let i=0;i<j.scanned;i++)push(steps[i],j.decisions[i])
    let finished=false,stopped=false
    const scan=async()=>{
        for(let i=j.scanned;i<steps.length;i++){
            check(j,signal)
            let split=true
            if(j.config.boundaries.provider!=='rules'){
                const v=await request(j,'boundaries',steps.slice(Math.max(0,i-1),i+1),signal)
                requireThat(/\b(NEW|CURRENT|OLD)\b/i.test(v),'Expected NEW or CURRENT from the boundary model')
                split=i===0||/\bNEW\b/i.test(v)
            }
            if(stopped)return
            check(j,signal)
            push(steps[i],split);j.decisions.push(split);j.scanned++;j.events=events.length
            if(i%30===0)await pause(0)
            checkpoint()
        }
        if(cursor.length)events.push(cursor)
        j.events=events.length;finished=true;signal_event.send()
    }
    const describe=async()=>{
        while(!finished||j.written<events.length){
            check(j,signal)
            if(stopped)return
            const blocks=events[j.written]
            if(!blocks){await signal_event.wait(signal);continue}
            let n=ruleNote(blocks[0],'',j.written)
            n.end=blocks.at(-1)!.end;n.evidence=blocks.map(s=>s.id);n.job=j.id
            n.boundaryModel=j.config.boundaries.provider==='rules'?'Rules':j.options.boundaryModel
            if(j.config.annotate.provider!=='rules'){
                const reply=await request(j,'annotate',blocks,signal)
                n=parseNote(new Scrubber(settings().terms).text(reply),n)
                n.model=j.options.annotateModel;n.origin='model';n.author=n.model
            }
            if(stopped)return
            check(j,signal)
            const ancestor=n.depth?j.preview.findLast(other=>other.depth<n.depth):undefined
            n.parent=ancestor?.id??''
            n.depth=ancestor?ancestor.depth+1:0
            j.instructions.push(JSON.stringify({id:j.written,depth:n.depth,summary:n.text,result:n.result}))
            j.preview.push(n);j.written++;checkpoint()
            if(j.written%25===0)await pause(0)
        }
    }
    const work=[scan(),describe()]
    try{await Promise.all(work)}catch(e){stopped=true;sibling.abort();await Promise.allSettled(work);throw e}
}
async function run(j:Work,controller:AbortController):Promise<void>{
    const signal=controller.signal
    const started=Date.now(),elapsed=j.elapsed,cpu=process.cpuUsage()
    let last=0
    const update=()=>{
        j.elapsed=elapsed+(Date.now()-started)/1000
        const done=(j.scanned/Math.max(1,j.total)+(j.scanned===j.total?j.written/Math.max(1,j.events):j.written/Math.max(1,j.total)))/2
        j.eta=done>0?Math.round(j.elapsed*(1-done)/done):null
        const used=process.cpuUsage(cpu)
        j.usage={cpu:Math.round((used.user+used.system)/Math.max(1,Date.now()-started)/10),rss:process.memoryUsage().rss}
        if(Date.now()>last+500){last=Date.now();persisted(j)}
    }
    j.state='running';j.error='';j.next=0;message(j,'Analysis started');persisted(j)
    try{
        const s=readSession(j.session,j.person,'editor')
        if(j.config.annotate.provider==='legacy'){
            const cfg=settings(),m=selected(cfg,'annotate',j.options.annotateProfile)
            requireThat(m.provider==='legacy'&&m.url===j.config.annotate.url,'The hosted endpoint changed')
            requireThat(local(m)||cfg.allowCloud&&s.allowCloud,'Remote permission was withdrawn',403)
            const release=await slots(local(m),cfg).acquire(signal)
            try{
                check(j,signal)
                j.preview=await hosted(s,{...m,model:j.options.annotateModel},signal,new Scrubber(cfg.terms),{
                    options:j.options,progress(notes,percent,eta){
                        check(j,signal)
                        j.preview=notes
                        j.written=notes.length
                        j.events=Math.max(notes.length,j.total)
                        j.scanned=Math.round(j.total*Math.min(100,percent)/100)
                        update()
                        if(eta!==undefined)j.eta=eta
                    }
                })
            }finally{release()}
            for(const n of j.preview)n.job=j.id
            j.scanned=j.total;j.written=j.events=j.preview.length
        }else if(j.options.promptStyle==='conversation'){
            const cfg=settings(),release=await slots(local(j.config.annotate),cfg).acquire(signal)
            try{
                await runConversation(j,s,signal,()=>{
                    check(j,signal)
                    if(!local(j.config.annotate)||!local(j.config.boundaries))requireThat(settings().allowCloud&&readSession(j.session,j.person,'editor').allowCloud,'Remote permission was withdrawn',403)
                },update)
            }finally{release()}
        }else await pipeline(j,signal,s.steps,update)
        check(j,signal)
        db.transaction(()=>{
            const fresh=for_update(j.session,j.person,'editor')
            attachLayer(fresh,j.config.annotate.provider==='rules'?'Rules':j.preview[0]?.model||j.options.annotateModel,j.preview,j.ownerName)
            save(fresh);j.state='complete';j.eta=0;message(j,'Saved a separate timeline');persisted(j)
        })()
    }catch(error){
        if(j.state as string==='running'){
            j.error=new Scrubber(settings().terms).text(error instanceof Error?error.message:'Unable to finish analysis')
            if(transient(error)&&j.retries<j.config.maxRetries){
                j.state='waiting';j.next=Date.now()+Math.max(error instanceof ProviderError?error.delay:0,10000*2**j.retries++)+Math.random()*800
            }else j.state='failed'
            message(j,j.error)
        }
    }finally{
        try{update();j.current='';persisted(j)}
        finally{snapshots.delete(j.id);running.delete(j.id);queueMicrotask(schedule)}
    }
}
function schedule(){
    const cfg=settings()
    slots(false,cfg)
    slots(true,cfg)
    for(const row of all<Stored>("SELECT data FROM jobs WHERE json_extract(data,'$.state') IN ('queued','waiting') ORDER BY rowid")){
        if(running.size>=cfg.concurrency)return
        const j=state(row)
        if(running.has(j.id)||j.next>Date.now())continue
        const c=new AbortController()
        running.set(j.id,c);snapshots.set(j.id,j)
        void run(j,c).catch(()=>{j.state='failed';j.error='Analysis could not be saved';persisted(j)})
    }
}
/** Enforce deadlines at startup and during unattended operation. */
export function purge_traces():void{
    const cfg=settings()
    const hours=cfg.keepTraces?cfg.traceHours??24:0
    for(const entry of all<Stored>("SELECT data FROM jobs WHERE json_extract(data,'$.config.keepTraces')=1")){
        const row=state(entry),j=snapshots.get(row.id)??row
        if(expire(j,hours))persisted(j)
    }
}
export function bootJobs():void{
    db.run("UPDATE jobs SET data=json_set(data,'$.state','queued') WHERE json_extract(data,'$.state')='running'")
    purge_traces()
    setInterval(purge_traces,60000).unref()
    schedule();setInterval(schedule,1000).unref()
}
