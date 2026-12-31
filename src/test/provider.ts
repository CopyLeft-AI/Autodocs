// External
import {once} from 'node:events'
import express from 'express'

export interface ProviderCall {model:string;input:string;stage:'boundaries'|'annotate';start:number;end:number;route:string}
export interface Simulator {
    calls:ProviderCall[];url:string;pauseNext:()=>{reached:Promise<void>;resume:()=>void}
    failNext:()=>void;peak:()=>number;stop:()=>void
}
/** Fake model completions preserve request and streaming semantics without touching a provider. */
export async function simulator(port=48277):Promise<Simulator>{
    const calls:ProviderCall[]=[]
    let concurrent=0,peak=0,failure=false
    let blocked:{reached:()=>void;ready:Promise<void>}|undefined
    const app=express()
    app.use(express.json({limit:'5mb'}))
    app.get('/stats',(_req,res)=>{res.json({requests:calls.length,inFlight:concurrent,maxInFlight:peak})})
    app.post(['/completions','/chat/completions','/v1/chat/completions','/api/generate','/api/chat'],async(req,res)=>{
        const data=req.body
        const input=String(data.prompt??data.messages?.at(-1)?.content??'')
        const summary=input.includes('<target id=')
        const visit:ProviderCall={input,model:data.model,stage:summary?'annotate':'boundaries',start:performance.now(),end:0,route:req.path}
        calls.push(visit)
        concurrent++;peak=Math.max(concurrent,peak)
        try{
            const wait=blocked
            blocked=undefined
            if(wait){wait.reached();await wait.ready}
            if(failure){
                failure=false
                res.status(429).set('Retry-After','1').json({error:'Synthetic rate limit'})
                return
            }
            await Bun.sleep(28)
            const index=input.match(/<target id="(\d+)"/)?.[1]??'0'
            const answer=summary?JSON.stringify({summary:'Review event '+index,result:'unknown',depth:0}):'NEW'
            const thinking=summary?'Synthetic provider diagnostic':''
            if(req.path==='/api/generate'){res.json({response:answer});return}
            if(req.path==='/api/chat'){res.json({message:{content:answer,thinking},done:true});return}
            const usage={prompt_tokens:120,completion_tokens:10,total_tokens:130}
            if(!data.stream){
                res.json({choices:[data.prompt?{text:answer}:{message:{content:answer},finish_reason:'stop'}],usage})
                return
            }
            res.type('text/event-stream')
            const fragment=(body:unknown)=>'data: '+JSON.stringify(body)+'\n\n'
            const payload=[fragment({choices:[{delta:{reasoning_content:thinking}}]}),
                fragment({choices:[{delta:{content:answer.slice(0,8)}}]}),
                fragment({choices:[{delta:{content:answer.slice(8)},finish_reason:'stop'}],usage}),'data: [DONE]\n\n'].join('')
            res.write(payload.slice(0,17))
            res.end(payload.slice(17))
        }finally{visit.end=performance.now();concurrent--}
    })
    const listener=app.listen(port,'127.0.0.1')
    await once(listener,'listening')
    return {calls,url:'http://127.0.0.1:'+port,peak:()=>peak,failNext:()=>{failure=true},
        pauseNext:()=>{
            let start!:()=>void,resume!:()=>void
            const reached=new Promise<void>(resolve=>{start=resolve})
            const ready=new Promise<void>(resolve=>{resume=resolve})
            blocked={reached:start,ready}
            return {reached,resume}
        },
        stop:()=>{listener.closeAllConnections();listener.close()}}
}
