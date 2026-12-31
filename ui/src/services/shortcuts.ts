// External
import Dexie from 'dexie'

export const commands={
    play:['Play or pause',' '],start:['Set range start','a'],end:['Set range end','b'],
    create:['New annotation','c'],focus:['Show just the selected range','f'],save:['Save annotation','s'],
    previous:['Previous command','arrowup'],next:['Next command','arrowdown'],
    back:['Move back one frame','arrowleft'],forward:['Move forward one frame','arrowright'],
    finish:['End of recording','end'],begin:['Start of recording','home'],
    expand:['Zoom in','='],shrink:['Zoom out','-'],remove:['Delete selected annotation','delete'],
    close:['Clear selection','escape'],protect:['Mark a private range','p'],
    cycle:['Loop the selection','l'],pin:['Add a bookmark','m']
} as const
export type Command=keyof typeof commands
export type Bindings=Record<Command,string>
const db=new Dexie('autodocs-controls')
db.version(1).stores({mapping:'user'})
const mapping=db.table<{user:string;bindings:Bindings}>('mapping')
export const ids=Object.keys(commands) as Command[]
/** Merge missing defaults without hiding conflicting bindings behind order of evaluation. */
export function defaults():Bindings{
    return Object.fromEntries(ids.map(key=>[key,commands[key][1]])) as Bindings
}
/** Keyboard mappings are local to the authenticated user. */
export async function bindings(user:string):Promise<Bindings>{
    const item=await mapping.get(user)
    const result=defaults()
    for(const key of ids)if(item?.bindings[key])result[key]=item.bindings[key]
    return result
}
/** Write only named bindings, excluding reactive proxies. */
export async function remember_keys(user:string,custom:Bindings):Promise<void>{
    const bindings=Object.fromEntries(ids.map(key=>[key,custom[key]]))
    await mapping.put(JSON.parse(JSON.stringify({user,bindings})))
}
/** Offer the nearest distinct frame, ignoring zero-time batches. */
export function seek_frame(frames:ReadonlyArray<readonly [number,...unknown[]]>,at:number,forward:boolean):number {
    let a=0,b=frames.length
    while(a<b){
        const i=(a+b)>>>1
        if(frames[i][0]<at||forward&&frames[i][0]===at)a=i+1
        else b=i
    }
    return frames[forward?a:a-1]?.[0]??(forward?at:0)
}
