// Ours
import type {Citation,Edition,Guide,Instruction,Session,Repetition,Attempt,Person} from '../../shared-types/records'
import {align_with} from '../../shared-types/align'
import {audit_guide} from '../../shared-types/guides'
import {uuid,now,requireThat} from './errors'
import {propose,suppressed} from './knowledge'
import {failed} from './review'
import {plain} from './privacy'
import {createHash} from 'node:crypto'

type Source=(id:string)=>Session|undefined
/** Fingerprints make staleness specific to one claim, even when the editor changes other ranges. */
export function evidence(s:Session,c:Citation):string|undefined {
    const step=s.steps.find(t=>c.event?t.id===c.event:t.start===c.start&&t.end===c.end)
    const note=c.note?s.notes.find(n=>n.id===c.note):undefined
    if(!step||step.start!==c.start||step.end!==c.end||suppressed(s,step)||c.note&&(!note||note.status==='rejected'))return
    return createHash('sha256').update(JSON.stringify([step,note,s.environment,s.license,s.consent,s.checks])).digest('hex')
}

/** Preserve a prior fingerprint unless the author explicitly selected the current source revision. */
export function anchor(instructions:Instruction[],source:Source):void {
    for(const step of instructions){
        step.id??=uuid()
        for(const c of step.sources){
            const s=source(c.session)
            requireThat(s,'The recording was removed or cannot be used. Remove its citation first.',409)
            if(c.revision===s.revision)c.fingerprint=evidence(s,c)
            requireThat(c.fingerprint,'Source unavailable or private. Review this instruction.',409)
        }
    }
}

/** Resolve one recording into proposals and key each by the exact source event. */
function by_event(s:Session):Map<string,Instruction> {
    return new Map(propose(s).map(step=>[step.sources[0].event!,step]))
}

/** Align ordered commands and file paths. Keep different outcomes and alternative edits explicit. */
export function merge_recordings(a:Session,b?:Session,anchors:import('../../shared-types/align').Match[]=[]):Instruction[] {
    if(!b)return propose(a)
    const left=by_event(a),right=by_event(b),out:Instruction[]=[]
    for(const [one,two] of align_with(a.steps,b.steps,anchors)){
        const first=one&&left.get(one.id),second=two&&right.get(two.id)
        if(!first&&!second)continue
        if(!first){out.push(second!);continue}
        if(!second){
            out.push(first.branch==='step'?{...first,branch:'alternative'}:first)
            continue
        }
        if(one&&two&&(failed(one)!==failed(two)||one.diff!==two.diff||one.command!==two.command||one.exit!==two.exit)){
            if(first.branch==='repair')out.push(first)
            else out.push({...first,branch:'alternative'})
            out.push(second)
        }else out.push({...second,sources:[...first.sources,...second.sources]})
    }
    return out
}

/** Start with one editorial draft. Never promote it to a published edition implicitly. */
export function new_guide(p:Person,s:Session,b?:Session,anchors:import('../../shared-types/align').Match[]=[]):Guide {
    const instructions=merge_recordings(s,b,anchors)
    anchor(instructions,id=>id===s.id?s:b)
    return {id:uuid(),owner:p.id,title:s.title,description:s.mission,instructions,parameters:[],revision:1,author:p.name,
        at:now(),published:0,editions:[],attempts:[],omitted:[],stale:[]}
}

/** Propagate changed evidence through the dependency graph before release. */
export function stale_steps(g:Edition,source:Source):Set<string> {
    const stale=new Set<string>()
    for(const step of g.instructions){
        for(const c of step.sources){
            const s=source(c.session)
            if(!s||!c.fingerprint||evidence(s,c)!==c.fingerprint)stale.add(step.id??step.title)
        }
    }
    let previous=-1
    while(stale.size!==previous){
        previous=stale.size
        for(const step of g.instructions)if(step.requires?.some(id=>stale.has(id)))stale.add(step.id??step.title)
    }
    return stale
}

/** Compare a reader's first unexpected output or missing command with the edition they followed. */
export function divergence(g:Edition,attempt:Session):number|undefined {
    const steps=attempt.steps.filter(t=>!suppressed(attempt,t))
    let seek=0
    for(const [index,instruction] of g.instructions.entries()){
        if(!instruction.command||!['step','prerequisite'].includes(instruction.branch))continue
        const n=steps.findIndex((step,i)=>i>=seek&&step.command===instruction.command)
        if(n<0||failed(steps[n]))return index
        if(instruction.check&&!plain(steps[n].output).includes(instruction.check))return index
        seek=n+1
    }
}

/** Show cohorts side by side. Absence of the extra command is a hypothesis, never a diagnosis. */
export function missing_prerequisites(g:Edition,attempts:Attempt[],source:Source):Repetition[] {
    const known=new Set(g.instructions.map(t=>t.command))
    const cohorts:{pass:Set<string>[];fail:Set<string>[]}={pass:[],fail:[]}
    const seen=new Set<string>()
    for(const a of [...attempts].reverse()){
        if(a.revision!==g.revision||a.verdict==='unknown'||!a.recording||seen.has(a.recording))continue
        const s=source(a.recording)
        if(!s)continue
        seen.add(a.recording)
        const first_failure=s.steps.findIndex(failed)
        const cutoff=first_failure<0?s.steps.length:first_failure
        const commands=s.steps.slice(0,cutoff).filter(step=>!suppressed(s,step)).map(step=>step.command).filter(cmd=>cmd&&!known.has(cmd))
        cohorts[a.verdict].push(new Set(commands))
    }
    const successes=cohorts.pass.length,failures=cohorts.fail.length
    if(!successes||!failures)return []
    const all=new Set(cohorts.pass.flatMap(set=>Array.from(set)))
    return Array.from(all).map(command=>({command,successes,failures,
        pass:cohorts.pass.filter(set=>set.has(command)).length,fail:cohorts.fail.filter(set=>set.has(command)).length}))
        .filter(row=>row.pass/row.successes>row.fail/row.failures)
}

/** Derived checks never alter an immutable saved edition. */
export function inspect_guide(g:Guide,source:Source):Guide {
    const stale=stale_steps(g,source)
    g.stale=g.instructions.filter(step=>stale.has(step.id??step.title)).map(step=>step.title)
    g.issues=audit_guide(g)
    g.candidates=missing_prerequisites(g,g.attempts,source)
    return g
}

/** Only publish the selected edition's prose. Do not copy private source URLs or personal attempts. */
export function reader_copy(g:Edition):Edition {
    return {...g,instructions:g.instructions.map(step=>({...step,sources:[]}))}
}
