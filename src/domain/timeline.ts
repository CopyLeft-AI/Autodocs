// External
import {z} from 'zod'
// Ours
import type {Note,Session,Person} from '../../shared-types/records'
import {editable_note,type TimelineAction} from '../../shared-types/changes'
import {requireThat,uuid,second} from './errors'
import {hiddenKind,type Scrubber} from './privacy'
import {private_ranges} from './visibility'
import {edit,logChange} from './review'

const id=z.string().min(1).max(512)
export const action_schema=z.discriminatedUnion('action',[
    z.object({action:z.literal('split'),id,at:z.number()}),
    z.object({action:z.literal('join'),id,with:id}),
    z.object({action:z.literal('resume'),id,start:z.number(),end:z.number()}),
    z.object({action:z.literal('challenge'),id,reason:z.string().trim().min(1).max(800)}),
    z.object({action:z.literal('restore'),index:z.number().int().min(0)}),
    z.object({action:z.literal('decision'),ids:z.array(id).min(1).max(500),status:z.enum(['accepted','rejected','deferred'])})
])

/** All parts of one gesture are committed together, with a history entry for each affected note. */
export function revise({s,actor,input,mask}:{s:Session;actor:Person;input:TimelineAction;mask:Scrubber}):string|undefined{
    const before=s.history.length
    const hide=private_ranges(s)
    const hidden=new Set(s.steps.filter(hide).map(t=>t.id))
    const notes=new Map(s.notes.map(n=>[n.id,n]))
    const visible=(n:Note):boolean=>!hiddenKind(n.kind)&&!hide(n)&&!n.evidence.some(id=>hidden.has(id))
    const find=(id:string):Note=>{
        const item=notes.get(id)
        requireThat(item,'Annotation unavailable',404)
        requireThat(visible(item),'Choose a range outside protected material',403)
        return item
    }
    const write=(value:Partial<Note>,prior?:Note):Note=>{
        const changed=edit(s,actor,value,mask,prior)
        requireThat(visible(changed),'This would include a private interval',403)
        return changed
    }
    const evidence=(start:number,end:number)=>s.steps.filter(t=>t.end>start&&t.start<end||t.start===start).map(t=>t.id)
    let selected:string|undefined
    if(input.action==='decision'){
        const affected=[...new Set(input.ids)].map(find)
        for(const row of affected)write({status:input.status},row)
        selected=affected[0].id
    }else if(input.action==='restore'){
        const original=s.history[input.index]?.before
        requireThat(original&&visible(original),'This version cannot be restored',409)
        const current=notes.has(original.id)?find(original.id):undefined
        selected=write({...editable_note(original),status:'pending'},current).id
    }else{
        const n=find(input.id)
        selected=n.id
        if(input.action==='split'){
            const at=second(input.at,s.duration)
            requireThat(n.start<at&&at<n.end,'Move the playhead inside this annotation')
            const first=write({end:at,status:'pending',evidence:evidence(n.start,at)},n)
            const right=write({...editable_note(n),start:at,status:'pending',evidence:evidence(at,n.end)})
            for(const child of [...s.notes])if(child.parent===first.id&&child.start>=at)write({parent:right.id},find(child.id))
            selected=right.id
        }else if(input.action==='join'){
            const other=find(input.with)
            requireThat(n.id!==other.id&&n.layer===other.layer&&n.parent===other.parent,'Choose two annotations on the same timeline and level')
            const [a,b]=[n,other].sort((a,b)=>a.start-b.start)
            const both=(left:string,right:string)=>Array.from(new Set([left,right].filter(Boolean))).join('\n')
            write({start:a.start,end:Math.max(a.end,b.end),text:both(a.text,b.text),
                reason:both(a.reason,b.reason),effect:both(a.effect,b.effect),fix:both(a.fix,b.fix),
                result:a.result===b.result?a.result:'partial',status:'pending',
                evidence:[...new Set([...a.evidence,...b.evidence])]},n)
            for(const child of [...s.notes])if(child.parent===other.id)write({parent:n.id},find(child.id))
            s.notes.splice(s.notes.indexOf(other),1)
            logChange(s,actor.name,'Fold into annotation',other)
        }else if(input.action==='resume'){
            requireThat(['goal','subgoal'].includes(n.kind),'Choose a goal to continue')
            requireThat(input.end<n.start||input.start>n.end,'Select a separate interval')
            const group=n.goal||n.id
            if(!n.goal)write({goal:group},n)
            selected=write({...editable_note(n),goal:group,start:input.start,end:input.end,status:'pending',
                result:'unknown',effect:'',fix:'',evidence:evidence(input.start,input.end)}).id
        }else{
            write({status:'deferred'},n)
            s.questions.push({id:uuid(),at:n.start,text:mask.text(input.reason),options:['Correct as written','Needs a correction','Missing context','I don’t know'],answer:'',by:'',deferred:false})
            logChange(s,actor.name,'Request clarification')
        }
    }
    const group=uuid()
    for(const entry of s.history.slice(before)){
        entry.operation=input.action+' · '+entry.operation
        entry.group=group
    }
    return selected
}
