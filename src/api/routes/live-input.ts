import type {LiveInput} from '../../../shared-types/records'
import {requireThat} from '../../domain/errors'

const MAX_PACKETS=64,MAX_ROOMS=128,INPUT_LIFETIME=15000
type PendingInput=LiveInput&{expires:number}
const pending=new Map<string,PendingInput[]>()

function fresh(room:string,after=0):PendingInput[]{
    const now=Date.now()
    const entries=pending.get(room)?.filter(input=>input.cursor>after&&input.expires>now)??[]
    if(entries.length)pending.set(room,entries)
    else pending.delete(room)
    return entries
}

// Keep keystrokes out of persisted recording data, even if a recorder disappears.
setInterval(()=>{for(const room of pending.keys())fresh(room)},5000).unref()

export function enqueue_input(room:string,data:string,next_cursor:()=>number):number{
    const entries=fresh(room)
    requireThat(entries.length<MAX_PACKETS&&(entries.length||pending.size<MAX_ROOMS),'The terminal input queue is full',429)
    const cursor=next_cursor()
    entries.push({cursor,data,expires:Date.now()+INPUT_LIFETIME})
    pending.set(room,entries)
    return cursor
}

export function read_input(room:string,after:number):LiveInput[]{
    return fresh(room,after).map(({cursor,data})=>({cursor,data}))
}

export function clear_input(room:string):void{
    pending.delete(room)
}
