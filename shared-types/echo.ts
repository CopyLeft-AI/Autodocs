import type {Frame,Recording} from './records'

/** Preserve the location of confirmed echoes only. Never persist the input payload. */
export function echoLocations(raw:Frame[],clean:Frame[]){
 const visible=new Set(clean)
 const matches:{at:number;output:number;length:number;enter:boolean}[]=[]
 let pos=0
 for(let i=0;i+1<raw.length;i++){
    const [at,type,keys]=raw[i],next=raw[i+1]
    if(type!=='i'||next[1]!=='o'||!visible.has(next))continue
    const enter=/[\r\n]$/.test(keys)
    const text=enter?keys.slice(0,-1):keys
    if(!keys||/[\x00-\x1f\x7f]/.test(text)||!next[2].startsWith(text))continue
    if(enter&&!/^\r?\n/.test(next[2].slice(text.length)))continue
    while(pos<clean.length&&clean[pos]!==next)pos++
    if(pos<clean.length)matches.push({at,output:pos,length:text.length,enter})
 }
 return matches
}

/** Restore input turns exclusively from text already visible on the cleaned terminal. */
export function conversationRecording(recording:Recording):Recording{
 if(!recording.echoes?.length)return recording
 const frames:Frame[]=[]
 let i=0
 recording.frames.forEach((f,index)=>{
    const echo=recording.echoes?.[i]
    if(echo?.output===index){
        if(f[1]==='o')frames.push([echo.at,'i',f[2].slice(0,echo.length)+(echo.enter?'\r':'')])
        i++
    }
    frames.push(f)
 })
 return {...recording,frames,echoes:undefined}
}
