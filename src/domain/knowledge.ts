import type {Session,Answer,Hit,Note,Step,Instruction} from '../../shared-types/records'
import {clock} from '../../shared-types/records'
import {plain,hiddenKind} from './privacy'
import {failed} from './review'
import {xml} from './cast'
import {intersects} from './visibility'

export function overlaps(n:{start:number;end:number},s:{start:number;end:number}):boolean{
    return n.start<s.end&&s.start<n.end||n.start===s.start
}
export function suppressed(s:Session,step:{start:number;end:number}):boolean{
    return s.notes.some(n=>hiddenKind(n.kind)&&n.status!=='rejected'&&intersects(n,step))
}
export function linked(s:Session,step:Step):Note[]{
    return s.notes.filter(n=>n.status!=='rejected'&&(n.evidence.includes(step.id)||overlaps(n,step)))
}
export function best(s:Session,step:Step):Note|undefined{
    const rows=linked(s,step).reverse()
    return rows.find(n=>n.status==='accepted')??rows.find(n=>n.origin==='human')??rows[0]
}
export interface Repair {error:Step; edits:Step[]; check?:Step}
/** Look for a repeat of the same check, not just the next successful command. */
export function repairs(s:Session):Repair[]{
    return s.steps.flatMap((step,i)=>{
        if(!step.command||!failed(step)||suppressed(s,step))return []
        const tail=s.steps.slice(i+1,i+15)
        const found=tail.findIndex(n=>n.command===step.command&&!failed(n)&&!suppressed(s,n))
        const check=found>=0?tail[found]:undefined
        const edits=tail.slice(0,found<0?2:found).filter(n=>!suppressed(s,n))
        return [{error:step,edits,check:check&&(check.exit===0||best(s,check)?.result==='success'||/\b(successful|passed|syntax is ok|ok|HTTP\/\S+ 2\d\d)\b/i.test(check.output))?check:undefined}]
    })
}
const terms=(s:string)=>Array.from(new Set(s.toLowerCase().match(/[\p{L}\d_./-]{2,}/gu)??[])).filter(t=>!['the','this','did','how','what','why','with','when','that','from','was','and','before'].includes(t)).slice(0,40)
export function score(q:string,text:string):number{
    if(!q)return 1
    const hay=text.toLowerCase(),keys=terms(q)
    return Number(hay.includes(q.toLowerCase()))*12+keys.filter(k=>hay.includes(k)).length/Math.max(1,keys.length)*10
}
export function sessionHits(s:Session,q:string,mode:string):Hit[]{
    const rows:Hit[]=[]
    function hit(at:number,kind:string,text:string,weight=1,info:Partial<Hit>={}){
        const relevance=score(q,text)
        if(!relevance)return
        const pos=Math.max(0,text.toLowerCase().indexOf(q.toLowerCase())-110)
        rows.push({sessionId:s.id,title:s.title,at,kind,text:text.slice(pos,pos+12000),score:relevance*weight,url:'/sessions/'+s.id+'?at='+at,
            project:s.project,tags:s.tags,created:s.createdAt,environment:s.environment,source:s.source,version:s.revision,...info})
    }
    for(const repair of repairs(s)){
        const n=best(s,repair.error)
        if(!repair.check&&!(n?.fix&&n.status==='accepted'))continue
        const what=repair.edits.map(e=>e.diff||e.command).filter(Boolean).join('\n')
        const verified=n?.status==='accepted'&&!!n.fix
        hit(repair.error.start,'repair',[repair.error.command,plain(repair.error.output).slice(0,220),verified?'Reviewed note: '+n.fix:'Changes before the next check: '+what,repair.check?'Repeated at '+clock(repair.check.start)+'. '+plain(repair.check.output).slice(0,160):'No repeated check'].join('\n'),1.8,{verified,tool:repair.error.command.split(' ')[0]})
    }
    if(mode==='hint')return rows
    hit(0,'session',[s.title,s.mission,s.environment,s.project,...s.tags].join(' '))
    for(const step of s.steps){
        if(suppressed(s,step))continue
        hit(step.start,step.diff?'file':failed(step)?'mistake':'command',[step.command,step.path,step.diff,plain(step.output)].filter(Boolean).join('\n'),1,{path:step.path||step.cwd,tool:best(s,step)?.tool||step.command.split(' ')[0]})
    }
    for(const note of s.notes)if(note.status!=='rejected'&&!hiddenKind(note.kind)&&!suppressed(s,note))hit(note.start,'note',[note.text,note.reason,note.effect,note.fix].filter(Boolean).join('\n'),note.status==='accepted'?1.5:1)
    for(const answer of s.questions)if(answer.answer&&!suppressed(s,{start:answer.at,end:answer.at}))hit(answer.at,'interview',answer.text+'\n'+answer.answer)
    return rows
}
export function results(hits:Hit[],mode:string):Answer{
    const selected=hits.sort((a,b)=>b.score-a.score).slice(0,mode==='hint'?1:100)
    const answer=mode==='search'?'':selected.slice(0,mode==='hint'?1:3).map((h,i)=>'['+(i+1)+'] '+h.title+' · '+clock(h.at)+'\n'+h.text).join('\n\n')
    return {hits:selected,answer}
}
export function propose(s:Session):Instruction[]{
    return s.steps.flatMap(step=>{
        if(suppressed(s,step))return []
        const n=best(s,step)
        const kind=n?.kind
        const branch:Instruction['branch']=failed(step)||kind==='mistake'?'repair':kind==='alternative'||kind==='prerequisite'?kind:!step.command&&!step.diff?'background':'step'
        return [{title:n?.text||step.command||'Inspect output',detail:step.diff||n?.effect||'',command:step.command,reason:n?.reason||'',expected:plain(step.output).slice(-600),branch,
        sources:[{session:s.id,revision:s.revision,start:step.start,end:step.end,note:n?.id,event:step.id}]}]
    })
}
export function explainXml(s:Session):string{
    return '<recording title="'+xml(s.title)+'">\n'+s.steps.filter(step=>!suppressed(s,step)).map(step=>{
        const info=best(s,step)
        return '  <event start="'+step.start+'" end="'+step.end+'" exit="'+(step.exit??'unknown')+'">\n    <user_input>'+xml(step.command)+'</user_input>\n    <system_output>'+xml(step.output)+'</system_output>\n    <summary>'+xml(info?.text??'')+'</summary>\n  </event>'
    }).join('\n')+'\n</recording>\n'
}
