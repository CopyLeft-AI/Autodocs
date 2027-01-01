import type {Frame} from '../../../shared-types/records'

export const MAX_SCREEN_BYTES=256*1024
export const MAX_SCREEN_FRAMES=1024
const MAX_ROOMS=96,SCREEN_LIFETIME=20000
type Grid={width:number;height:number}
type ScreenBatch={cursor:number;frames:Frame[];bytes:number;expires:number;grid:Grid}
type Screen={until:number;batches:ScreenBatch[];grid:Grid;base:Grid;discarded:number;reset:number;frames:number;bytes:number}
const screens=new Map<string,Screen>()

function drop_first(screen:Screen):void{
    const batch=screen.batches.shift()!
    screen.bytes-=batch.bytes
    screen.frames-=batch.frames.length
    screen.discarded=batch.cursor
    screen.base=batch.grid
}
function prune(screen:Screen):void{
    const now=performance.now()
    while(screen.batches.length&&(screen.bytes>MAX_SCREEN_BYTES||screen.frames>MAX_SCREEN_FRAMES||screen.batches[0].expires<=now))drop_first(screen)
}
setInterval(()=>{
    const now=Date.now()
    for(const [id,screen] of screens){
        if(screen.until<=now)screens.delete(id)
        else prune(screen)
    }
},5000).unref()

export function resize_grid(grid:Grid,frames:Frame[]):Grid{
    const resize=frames.findLast(frame=>frame[1]==='r')
    if(!resize)return grid
    const [width,height]=resize[2].split('x').map(Number)
    return {width,height}
}

export function publish_screen(id:string,update:{cursor:number;until:number;frames:Frame[];bytes:number;reset:boolean;grid:()=>Grid}):void{
    const {cursor,until,frames,bytes,reset,grid}=update
    let screen=screens.get(id)
    if(!screen){
        if(screens.size>=MAX_ROOMS)screens.delete(screens.keys().next().value!)
        const base=grid()
        screen={until,batches:[],grid:base,base,discarded:cursor-1,reset:0,frames:0,bytes:0}
    }
    // Keep room access bounds and forget raw output before a private interval.
    screen.until=until
    if(reset){
        screen.batches=[];screen.frames=0;screen.bytes=0
        screen.base=screen.grid;screen.discarded=frames.length?cursor-1:cursor;screen.reset=cursor
    }
    if(frames.length){
        screen.grid=resize_grid(screen.grid,frames)
        screen.batches.push({cursor,frames,bytes,expires:performance.now()+SCREEN_LIFETIME,grid:screen.grid})
        screen.frames+=frames.length;screen.bytes+=bytes
    }
    prune(screen)
    screens.delete(id)
    screens.set(id,screen)
}

export function screen_page(id:string,after:number,limit:number):{frames:Frame[];grid:Grid;screenOffset:number;screenReset:boolean}|undefined{
    const screen=screens.get(id)
    if(!screen||screen.until<=Date.now())return
    prune(screen)
    const screenReset=after===0||after<screen.discarded||after<screen.reset
    const cursor=screenReset?screen.discarded:after
    const page=screen.batches.filter(batch=>batch.cursor>cursor).slice(0,limit)
    return {frames:page.flatMap(batch=>batch.frames),grid:screen.base,screenReset,screenOffset:page.at(-1)?.cursor??cursor}
}

export function clear_screen(id:string):void{
    screens.delete(id)
}
