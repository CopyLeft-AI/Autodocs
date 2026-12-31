import Dexie, {type Table} from 'dexie'
import {editable_note,type EditableNote} from '../../../shared-types/changes'
import type {Note} from '../../../shared-types/records'
export interface Layout {left:string;right:string;evidence:string;vertical:boolean;mobile:string;speed:number;skip:boolean;loop:boolean;focus:boolean}
export interface Position {key:string;user:string;session:string;at:number;zoom:number;layer:string;updated:number;selected?:string;a?:number;b?:number;layout?:Layout}
export interface Draft {key:string;user:string;session:string;tab:string;revision:number;text:string;id:string;start:number;end:number;updated:number;base?:EditableNote;value?:EditableNote}
class LocalEdits extends Dexie{
    positions!:Table<Position,string>
    drafts!:Table<Draft,string>
    constructor(){
        super('autodocs-edits')
        this.version(1).stores({positions:'key,user,updated',drafts:'key,user,session,updated'})
    }
}
const db=new LocalEdits()
const tab=crypto.randomUUID()
export const position=(user:string,session:string)=>db.positions.get(user+'.'+session)
export async function lastSession(user:string){
    const rows=await db.positions.where('user').equals(user).sortBy('updated')
    return rows.at(-1)?.session??''
}
export function remember(input:Omit<Position,'key'|'updated'>){
    const {user,session,at,zoom,layer,selected,a,b}=input
    const layout=input.layout
    const value:Position={key:user+'.'+session,user,session,at,zoom,layer,selected,a,b,updated:Date.now(),layout:layout?{
        left:layout.left,right:layout.right,evidence:layout.evidence,vertical:layout.vertical,mobile:layout.mobile,
        speed:layout.speed,skip:layout.skip,loop:layout.loop,focus:layout.focus}:undefined}
    return db.positions.put(JSON.parse(JSON.stringify(value)))
}
/** Write drafts by tab and note. Do not retain free text for a private marker. */
export async function writeDraft(input:{user:string;session:string;revision:number;current:Note;base:EditableNote;remove:boolean}){
    const {user,session,revision,current,base,remove}=input
    const {id,text,start,end}=current
    const key=[user,session,tab,id||'new'].join('.')
    const value:Draft={key,user,session,tab,revision,text,id,start,end,updated:Date.now(),base,value:editable_note(current)}
    const snapshot=JSON.parse(JSON.stringify(value))
    return db.transaction('rw',db.drafts,async()=>{
        const prev=await db.drafts.get(key)
        if(prev&&prev.updated>value.updated)return
        if(remove||['password','passwordAgain','secret'].includes(current.kind))return db.drafts.delete(key)
        await db.drafts.put(snapshot)
    })
}
export async function drafts(user:string,session:string){
    return db.drafts.where('session').equals(session).filter(d=>d.user===user).reverse().sortBy('updated')
}
export const discard=(key:string)=>db.drafts.delete(key)
