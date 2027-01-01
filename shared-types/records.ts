/** Public records. Times are seconds relative to the source recording. */
export type Frame = [number,'o'|'i'|'r'|'m'|'x',string]
export interface Recording {
    echoes?:{at:number;output:number;length:number;enter:boolean}[]
    width:number; height:number; frames:Frame[]; duration:number
    timestamp?:number; version:number; masked:number; reconstructed?:boolean
    theme?:{fg:string;bg:string;palette:string}; idleTimeLimit?:number
}
export interface Step {
    id:string; start:number; end:number; command:string; output:string; exit:number|null
    path?:string; diff?:string; cwd?:string; inside?:string; sourceId?:string; state?:string
}
export type Outcome='unknown'|'success'|'failure'|'partial'
export type Access='owner'|'editor'|'viewer'
export interface Person {id:string; name:string; email:string; admin:boolean; configure:boolean}
export interface Revision {at:string; who:string; operation:string; before?:Note; after?:Note; sourceId?:string;group?:string}
export interface Note {
    automate?:string;preimage?:string
    id:string; layer:string; start:number; end:number; text:string; kind:string
    result:Outcome; depth:number; tool:string; reason:string; effect:string; fix:string
    parent:string; evidence:string[]; status:'pending'|'accepted'|'rejected'|'deferred'
    origin:'human'|'model'|'import'|'rules'; author:string; editor:string
    model?:string; boundaryModel?:string; job?:string; sourceId?:string
    sourceDepth?:number; goal?:string; subtools?:string[]; secrets?:string[]; mistake?:string
}
export interface Layer {id:string; name:string; color:string;sourceId?:string}
export interface Question {id:string; at:number; text:string; options:string[]; answer:string; by:string; deferred:boolean; clip?:string;sourceId?:string}
export interface Summary {
    id:string; title:string; owner:string; createdAt:string; duration:number
    access:Access; source:string; consent:string; license:string; project:string
    live:boolean; revision:number; kept:boolean; masked:number; count:number; pending:number; steps:number
    unanswered?:number;labels?:string[];system?:string;goal?:string;privateCount?:number;byName?:string
}
export interface Session extends Omit<Summary,'steps'> {
    offsets?:Record<string,number>
    recording:Recording; steps:Step[]; notes:Note[]; layers:Layer[]; history:Revision[]
    questions:Question[]; mission:string; plan:string; environment:string; checks:string[]
    allowCloud:boolean; training:boolean; related:string[]; tags:string[]
    importWarnings?:string[]
    provenance?:{id?:string; origin?:string; started?:string; shell?:string; source?:string; consent?:string; license?:string}
}
export interface LiveInvitation {url:string;ssh?:string}
export interface LiveInput {cursor:number;data:string}
export const MAX_LIVE_INPUT_BYTES=4096
export interface Room {
    title:string;frames:Frame[];width:number;height:number;offset:number;active:boolean;control:boolean;ended:boolean
    rawScreen?:boolean;screenOffset?:number;screenReset?:boolean
}
export interface Hit {
    sessionId:string;title:string;at:number;text:string;url:string;score:number;kind:string
    heading?:string;path?:string;project?:string;tags?:string[];created?:string;tool?:string
    source?:string;verified?:boolean;environment?:string;version?:number
}
export interface Answer {answer:string;hits:Hit[];source?:'excerpt'|'local model';unavailable?:string}
export interface Citation {session:string;revision:number;start:number;end:number;note?:string;fingerprint?:string;event?:string}
export interface Instruction {
    id?:string;requires?:string[];hints?:string[];check?:string
    title:string; detail:string; command:string; expected:string; reason:string
    branch:'step'|'repair'|'alternative'|'prerequisite'|'background';sources:Citation[]
}
export interface Edition {
    parameters?:Parameter[]
    title:string; instructions:Instruction[]; author:string; at:string; revision:number; description:string
}
export interface Parameter {name:string;example:string;kind:'port'|'word'|'path';tested:string[]}
export interface Attempt {
    who:string;environment:string;verdict:'pass'|'fail'|'unknown';note:string;at:string;revision:number;step:number
    observation?:string;recording?:string;divergence?:number
}
export interface GuideEvidence {
    instruction:string;message:string;level:'review'|'blocked'
}
export interface Omission {title:string;command:string;reason:string;sources:Citation[]}
export interface Repetition {
    command:string;pass:number;fail:number;successes:number;failures:number
}
export interface Guide extends Edition {
    id:string; owner:string; published:number; editions:Edition[]; stale:string[]
    attempts:Attempt[];omitted?:Omission[];issues?:GuideEvidence[];candidates?:Repetition[]
}
export const noteKinds = ['goal','subgoal','step','tool','subtool','mistake','mistakeReason','mistakeResult','discovery','successResult','successFailure','successUnknown','passwordPrompt','password','passwordAgain','secret','license','copyright','question','fix','check','alternative','prerequisite','handover']
export const formats = ['markdown','incident','bash','dockerfile','jsonl','xml','training','session','tintin'] as const
export type Format=typeof formats[number]
/** Parse absolute seconds, minutes:seconds or hours:minutes:seconds. Reject incomplete edits. */
export function parse_clock(text:string):number|undefined {
    const value=text.trim().replace(',','.')
    if(!/^(?:\d+:){0,2}\d+(?:\.\d+)?$/.test(value))return
    const parts=value.split(':').map(Number)
    if(parts.slice(1).some(n=>n>=60))return
    const seconds=parts.reduce((time,n)=>time*60+n,0)
    if(Number.isFinite(seconds))return seconds
}

/** Format absolute recording time without rounding a seek into a different second. */
export function clock(t:number,exact=false):string{
    const ms=Math.floor(Math.max(0,t||0)*1000)
    return [Math.floor(ms/3600000),Math.floor(ms/60000)%60,Math.floor(ms/1000)%60].slice(ms>=3600000?0:1).map(n=>String(n).padStart(2,'0')).join(':')+(exact?'.'+String(ms%1000).padStart(3,'0'):'')
}
