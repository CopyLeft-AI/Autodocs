import type {Imported} from './cast'
import type {Session,Note,Step,Question,Person} from '../../shared-types/records'
import {noteKinds} from '../../shared-types/records'
import {annotation,layer} from './cast'
import {hiddenKind,Scrubber,plain} from './privacy'
import {concise,now,requireThat,uuid,second} from './errors'
import {z} from 'zod'
export function failed(step:Step):boolean{
    return step.exit!==null?step.exit!==0:/\b(error|failed|command not found|fatal|invalid parameter|permission denied|no such file)\b/i.test(plain(step.output))
}
export function questions(steps:Step[]):Question[]{
    const ask=(at:number,text:string,options:string[]):Question=>({id:uuid(),at,text,options,answer:'',by:'',deferred:false})
    const list=[ask(0,'What were you trying to accomplish?',['Install software','Change a configuration','Diagnose a problem','Check that a change works'])]
    const ports=new Set<string>(),files=new Set<string>()
    for(const [i,s] of steps.entries()){
        if(list.length>=64)break
        if(s.command.includes('[PRIVATE')||s.output.includes('[PRIVATE'))continue
        const port=(s.diff||s.command).match(/(?:^|\n)\+?\s*listen\s+(\d{1,5})\b|(?:localhost|127\.0\.0\.1):(\d{1,5})\b/)
        const number=port?.[1]??port?.[2]
        if(number&&!ports.has(number)&&Number(number)<=65535){
            ports.add(number)
            list.push(ask(s.start,'Why did you choose port '+number+'?',['Required by the service','Avoid a conflict','Use an unprivileged port','Only for this example']))
        }
        if(s.path&&s.diff&&!files.has(s.path)&&files.size<8){
            files.add(s.path)
            list.push(ask(s.start,'What did you know about this file before changing it?',['It was the active configuration','I checked the defaults','I followed a reference','I was testing a hypothesis']))
        }
        if(!failed(s))continue
        list.push(ask(s.start,'What did you expect when this command failed?',['A successful check','The failure was intentional','A different error','I was exploring']))
        const next=steps[i+1]
        if(next&&!next.command.includes('[PRIVATE'))list.push(ask(next.start,'What led you to this next step?',['The error message','A guide','A similar problem','Advice from someone else']))
    }
    list.push(ask(steps.at(-1)?.start??0,'How did you verify the outcome?',['A test passed','I checked the output','Someone else verified it','Still unverified']))
    return list
}
export function newSession(user:string,data:Imported,meta:Record<string,unknown>,live=false):Session{
    const {title,recording,notes,layers,steps}=data
    return {id:uuid(),owner:user,access:'owner',revision:1,createdAt:now(),title:concise(meta.title,220)||title||'Untitled session',recording,duration:recording.duration,notes,layers,steps,
        source:concise(meta.source)||'Asciinema',project:concise(meta.project),license:concise(meta.license)||'Unspecified',consent:concise(meta.consent)||'Private',
        masked:recording.masked,kept:meta.retainOriginal===true,live,history:[],count:notes.length,pending:notes.length,
        questions:live?[]:questions(steps),mission:'',plan:'',environment:'',checks:[],training:false,allowCloud:false,related:[],tags:[]}
}
const short=z.string().max(512)
const detail=z.string().max(50000)
export const fields=z.object({
    start:z.number(),end:z.number(),layer:short,text:detail,kind:short,
    goal:short,subtools:z.array(short).max(64),mistake:detail,
    result:z.enum(['success','failure','partial','unknown']),status:z.enum(['pending','accepted','rejected','deferred']),
    depth:z.number().int().min(0).max(1000),tool:short,parent:short,reason:detail,effect:detail,fix:detail,evidence:z.array(short).max(2000)
}).partial()
export const metadata=z.object({title:short.trim().min(1),mission:detail,plan:detail,environment:detail,checks:z.array(short),project:short,
    related:z.array(z.string().uuid()).max(24),offsets:z.record(z.string().uuid(),z.number().min(-31536000).max(31536000)),
    tags:z.array(short),consent:short,license:short,training:z.boolean(),allowCloud:z.boolean()}).partial()
export function logChange(s:Session,user:string,operation:string,before?:Note,after?:Note):void{
    s.history.push({at:now(),who:user,operation,before:before?structuredClone(before):undefined,after:after?structuredClone(after):undefined})
}
export function edit(s:Session,p:Person,input:unknown,mask:Scrubber,existing?:Note):Note{
    const parsed=fields.parse(input)
    if(parsed.kind==='verification')parsed.kind='check'
    const n:Note=existing?{...existing,...parsed}:{...annotation(s.layers[0].id,0,0,''),...parsed,author:p.name,origin:'human'}
    requireThat(n.evidence.every(id=>s.steps.some(step=>step.id===id)),'An evidence link is missing')
    n.editor=p.name
    // Permission to replay one reviewed instruction never survives a change to it.
    delete n.automate
    delete n.preimage
    second(n.start,s.duration);second(n.end,s.duration)
    requireThat(n.start<=n.end,'End precedes start')
    requireThat(s.layers.some(l=>l.id===n.layer),'Unknown timeline')
    requireThat(noteKinds.includes(n.kind)||existing?.kind===n.kind,'Choose an annotation type')
    const seen=new Set([n.id])
    let parent=n.parent
    while(parent){
        const node=s.notes.find(row=>row.id===parent)
        requireThat(node&&!seen.has(parent),'Invalid parent or circular goal')
        seen.add(parent);parent=node.parent
    }
    if(n.parent)n.depth=s.notes.find(a=>a.id===n.parent)!.depth+1
    for(const k of ['text','tool','reason','effect','fix'] as const)n[k]=mask.text(n[k])
    if(n.goal)n.goal=mask.text(n.goal)
    if(n.mistake)n.mistake=mask.text(n.mistake)
    if(n.subtools)n.subtools=n.subtools.map(v=>mask.text(v))
    if(hiddenKind(n.kind)){n.text='[PRIVATE]';n.tool=n.reason=n.effect=n.fix='';n.mistake=n.goal='';n.subtools=[]}
    requireThat(n.text.trim().length,'Enter an explanation')
    if(existing)s.notes.splice(s.notes.indexOf(existing),1,n)
    else s.notes.push(n)
    logChange(s,p.name,existing?'Edit':'Create',existing,n)
    return n
}
export function ruleNote(step:Step,track:string,index:number):Note{
    const command=plain(step.command)
    const tool=command.replace(/^sudo +/,'').split(/\s+/)[0]||'Terminal'
    const bad=failed(step)
    const text=step.diff?'Edit '+step.path:command||plain(step.output).split('\n')[0]||'Terminal output'
    const n=annotation(track,step.start,step.end,text.slice(0,400))
    return {...n,origin:'rules',model:'Rules',author:'Local rules',tool,result:bad?'failure':step.exit===0?'success':'unknown',kind:bad?'mistake':'step',effect:bad?plain(step.output).slice(0,350):'',evidence:[step.id],depth:index?1:0}
}
export function attachLayer(s:Session,name:string,rows:Note[],who:string):void{
    const track=layer(name)
    s.layers.push(track)
    for(const row of rows){
        const n={...row,layer:track.id}
        s.notes.push(n)
        logChange(s,who,'Add layer',undefined,n)
    }
}
