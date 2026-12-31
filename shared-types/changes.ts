// Ours
import type {Note} from './records'

/** Complex edits share a single optimistic revision check and revision-log group. */
export type TimelineAction=
    | {action:'split';id:string;at:number}
    | {action:'join';id:string;with:string}
    | {action:'resume';id:string;start:number;end:number}
    | {action:'challenge';id:string;reason:string}
    | {action:'restore';index:number}
    | {action:'decision';ids:string[];status:'accepted'|'rejected'|'deferred'}
export interface TimelineResult {selected?:string; revision:number}
export const editable_fields=['text','start','end','kind','tool','result','reason','effect','fix','parent','depth','layer','status','evidence','goal','subtools','mistake'] as const
export type Editable=typeof editable_fields[number]
export type EditableNote=Pick<Note,Editable>

/** Serialize precisely the fields that can be changed through the annotation form. */
export function editable_note(n:Note):EditableNote{
    return {text:n.text,start:n.start,end:n.end,kind:n.kind,tool:n.tool,result:n.result,reason:n.reason,effect:n.effect,
        fix:n.fix,parent:n.parent,depth:n.depth,layer:n.layer,status:n.status,evidence:Array.from(n.evidence),
        goal:n.goal,mistake:n.mistake,subtools:n.subtools?Array.from(n.subtools):undefined}
}

/** An automatic merge may only apply changes to fields untouched by the other editor. */
export function compare_edits(base:EditableNote,local:EditableNote,remote:EditableNote){
    const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b)
    const changes=editable_fields.filter(k=>!same(base[k],local[k]))
    const conflicts=changes.filter(k=>!same(base[k],remote[k])&&!same(local[k],remote[k]))
    const patch=Object.fromEntries(changes.map(k=>[k,local[k]])) as Partial<EditableNote>
    return {patch,conflicts}
}
