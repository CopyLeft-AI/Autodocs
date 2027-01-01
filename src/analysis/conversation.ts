import {z} from 'zod'
import type {Note,Session} from '../../shared-types/records'
import {annotation} from '../domain/cast'
import type {Scrubber} from '../domain/privacy'
import {requireThat} from '../domain/errors'

const index=z.number().int().nonnegative()
const pairs=z.array(z.tuple([index,z.string()]))
const item=z.object({
    idx:index,summary:z.string().optional(),depth:z.number().int().optional(),program:z.string().nullish(),
    start:z.number().optional(),end:z.number().optional(),xml:z.string().optional(),
    branch:z.tuple([index,index]).optional(),outcome:z.string().optional(),marks:pairs.optional(),outcomes:pairs.optional()
})
const model=z.object({model:z.string()})
const payload=z.object({models:z.object({boundaries:model,annotate:model}).optional(),content:z.array(z.unknown()).max(100000)})
const verdict=(label?:string)=>label==='success'||label==='failure'||label==='partial'?label:'unknown'

/** Service ordinals link annotations. Only observed timestamps locate them in a recording. */
export function conversation(data:unknown,s:Session,fallback:string,scrub:Scrubber):Note[]{
    const {models,content}=payload.parse(data)
    const rows=content.map(v=>item.parse(typeof v==='string'?JSON.parse(v):v)).sort((a,b)=>a.idx-b.idx)
    const events=new Map<number,Note>(),parents:Note[]=[]
    const marks=new Map(rows.flatMap(r=>r.marks??[])),outcomes=new Map(rows.flatMap(r=>r.outcomes??[]))
    const author=scrub.text(models?.annotate.model??fallback)
    function make(row:z.infer<typeof item>,start:number,end:number):Note{
        requireThat(row.summary&&row.summary.trim(),'Missing event description')
        requireThat(0<=start&&start<=end&&end<=s.duration+0.001,'Hosted response lies outside this recording')
        const note=annotation('',Math.min(s.duration,start),Math.min(s.duration,end),scrub.text(row.summary))
        note.author=note.model=author
        note.boundaryModel=scrub.text(models?.boundaries.model??fallback)
        note.origin='model'
        note.sourceId=String(row.idx)
        return note
    }
    const groups=rows.filter(r=>r.branch).sort((a,b)=>a.branch![0]-b.branch![0]||b.branch![1]-a.branch![1])
    let step=0
    for(const row of rows){
        if(row.branch||row.marks||row.outcomes)continue
        requireThat(!events.has(row.idx),'The service returned duplicate event indices')
        let start=row.start,end=row.end
        for(const match of row.xml?.matchAll(/<[\w:-]+\s+[^<>]*?\btimestamp=["']([\d.eE+-]+)["']/g)??[]){
            start??=Number(match[1])
            if(row.end===undefined)end=Number(match[1])
        }
        const timed=start!==undefined&&end!==undefined
        const n=make(row,timed?start!:0,timed?end!:0)
        if(!timed)n.reason='The hosted service returned event '+row.idx+' without times. Locate the original evidence before accepting.'
        else{
            while(step<s.steps.length&&s.steps[step].end<n.start)step++
            for(let i=step;i<s.steps.length&&s.steps[i].start<=n.end;i++)n.evidence.push(s.steps[i].id)
        }
        n.tool=scrub.text(row.program??'')
        n.result=verdict(outcomes.get(row.idx)??row.outcome)
        const mark=marks.get(row.idx)
        if(mark==='error')n.kind='mistake'
        if(mark==='repair')n.kind='fix'
        n.sourceDepth=row.depth
        if(!groups.length){
            n.depth=Math.min(parents.length,Math.max(0,parents.length+(row.depth??0)))
            n.parent=parents[n.depth-1]?.id??''
            parents.splice(n.depth,parents.length,n)
        }
        events.set(row.idx,n)
    }
    const stack:{last:number;note:Note}[]=[],notes:Note[]=[]
    let cursor=0
    for(const [idx,event] of events){
        while(stack.length&&stack.at(-1)!.last<idx)stack.pop()
        while(cursor<groups.length&&groups[cursor].branch![0]===idx){
            const row=groups[cursor++],last=row.branch![1],tail=events.get(last)
            requireThat(tail&&last>=idx&&(!stack.length||last<=stack.at(-1)!.last),'Invalid goal range')
            const goal=make(row,event.start,tail.end)
            goal.kind=stack.length?'subgoal':'goal';goal.goal=goal.text
            goal.result=verdict(row.outcome)
            goal.depth=stack.length
            goal.parent=stack.at(-1)?.note.id??''
            stack.push({last,note:goal})
            notes.push(goal)
        }
        if(stack.length){event.depth=stack.length;event.parent=stack.at(-1)!.note.id}
        notes.push(event)
    }
    requireThat(cursor===groups.length&&notes.length,'Incomplete conversation result')
    return notes
}
