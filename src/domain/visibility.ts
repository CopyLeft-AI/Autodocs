// Ours
import type { Frame, Note, Session } from '../../shared-types/records'
import { hiddenKind } from './privacy'

interface Span {start:number;end:number}

/** Endpoints are inclusive for private ranges, including zero-duration marks. */
export function intersects(a:Span,b:Span):boolean {
    return a.start<=b.end && b.start<=a.end
}

/** A human must remove a protection explicitly, even if it came from an import. */
export function is_private(note:Note):boolean {
    return hiddenKind(note.kind) && note.status!=='rejected'
}

/** Coalesce overlaps and binary-search them. A long recording can have millions of frames. */
export function private_ranges(s:Session):(span:Span)=>boolean {
    const ranges:Span[]=[]
    for(const n of s.notes.filter(is_private).sort((a,b)=>a.start-b.start)){
        const last=ranges.at(-1)
        if(last&&n.start<=last.end)last.end=Math.max(last.end,n.end)
        else ranges.push({start:n.start,end:n.end})
    }
    return span=>{
        let lo=0,hi=ranges.length
        while(lo<hi){
            const middle=(lo+hi)>>>1
            if(ranges[middle].end<span.start)lo=middle+1
            else hi=middle
        }
        return lo<ranges.length && ranges[lo].start<=span.end
    }
}

/** Redact every field derived from the same observation, including prior edits. */
function restricted(note:Note):Note {
    return {...note,text:'[PRIVATE]',tool:'',reason:'',effect:'',fix:'',sourceId:undefined,
        goal:undefined,mistake:undefined,subtools:undefined,secrets:undefined,automate:undefined,preimage:undefined}
}

/**
 * Use this projection for every reader, including the owner and inference.
 * Updates re-read the stored record to preserve unrelated protected content.
 */
export function visible_session(s:Session):Session {
    if(!s.notes.some(is_private))return s
    const hide=private_ranges(s)
    const hidden_steps=new Set(s.steps.filter(hide).map(step=>step.id))
    const project=(n:Note):Note=>hide(n)||n.evidence.some(id=>hidden_steps.has(id))?restricted(n):n
    const frames:Frame[]=[]
    let gap=false
    for(const f of s.recording.frames){
        const hidden=hide({start:f[0],end:f[0]})
        if(hidden&&!gap)frames.push([f[0],'m','Private interval'],[f[0],'o','\r\n[Private interval]\r\n'])
        if(!hidden||f[1]==='r')frames.push(f)
        gap=hidden
    }
    return {
        ...s,
        recording:{...s.recording,frames,echoes:undefined},
        steps:s.steps.map(step=>hidden_steps.has(step.id)?
            {id:step.id,start:step.start,end:step.end,command:'',output:'[PRIVATE]',exit:null}:step),
        questions:s.questions.filter(q=>!hide({start:q.at,end:q.at})),
        notes:s.notes.map(project),
        history:s.history.map(h=>({...h,before:h.before&&project(h.before),after:h.after&&project(h.after)}))
    }
}
