import {request_url} from '../../shared-types/endpoints'
import type {Model,Stage,RunOptions} from '../../shared-types/models'
import {object,parseJson} from '../domain/cast'

export interface ResponseText {answer:string;reasoning:string;finish:string;usage:Record<string,number>}
export class ProviderError extends Error{
    constructor(message:string,public retry=true,public delay=0){super(message)}
}
export function delay(header:string|null):number{
    if(!header)return 0
    return Math.max(0,Number.isFinite(Number(header))?Number(header)*1000:(Date.parse(header)||0)-Date.now())
}
function delta(result:ResponseText,raw:unknown,ollama:boolean){
    const row=object(raw)
    if(row.error)throw new ProviderError('Provider returned an error in the response stream')
    const part=ollama?row:Array.isArray(row.choices)&&row.choices.length?object(row.choices[0]):{}
    const msg=object(part.message??part.delta??{})
    result.answer+=String(msg.content??part.text??row.response??'')
    result.reasoning+=String(msg.reasoning_content??msg.thinking??msg.reasoning??'')
    if(part.finish_reason||row.done)result.finish=String(part.finish_reason??row.done_reason??'stop')
    if(row.usage&&typeof row.usage==='object')for(const [k,v] of Object.entries(row.usage))if(typeof v==='number')result.usage[k]=v
    if(ollama&&row.done){
        result.usage.prompt_tokens=Number(row.prompt_eval_count??0)
        result.usage.completion_tokens=Number(row.eval_count??0)
    }
}
const note_schema={
    type:'object',additionalProperties:false,
    properties:{
        summary:{type:'string',minLength:1},tool:{type:'string'},depth:{type:'integer',minimum:0},
        result:{type:'string',enum:['success','failure','partial','unknown']},
        mistake:{type:'boolean'},reason:{type:'string'},consequence:{type:'string'}
    },
    required:['summary','tool','depth','result','mistake','reason','consequence']
}
/** Handle complete responses and arbitrarily fragmented chat and Ollama streams. */
export async function infer(m:Model,stage:Stage,prompt:string,opt:RunOptions,signal:AbortSignal,live:(text:string)=>void,structured=false):Promise<ResponseText>{
    if(m.provider==='ssh'){
        const {connection}=await import('../auth/inference-vault')
        const {with_ssh}=await import('./ssh')
        const remote=connection(m)
        const deadline=AbortSignal.any([signal,AbortSignal.timeout((600+m.timeout)*1000)])
        return with_ssh(remote,m.model,deadline,url=>infer(
            {...m,provider:remote.engine,url,key:undefined,ssh:undefined,raw:false},stage,prompt,opt,deadline,live,true))
    }
    const stream=stage==='annotate'
    const ollama=m.provider==='ollama',thinking=opt.allowThinking&&m.thinking>0
    const limit=m.output+(thinking?m.thinking:0)
    const schema=stream?note_schema:{type:'string',enum:['NEW','CURRENT']}
    const format=ollama?{format:schema}:{response_format:{type:'json_schema',json_schema:{name:'analysis',strict:true,schema}}}
    const request={model:m.model,messages:[{role:'user',content:prompt}],stream,...(structured?format:{})}
    const raw=m.raw&&stage==='boundaries'&&(ollama||m.provider==='llamacpp')
    const common=raw?{model:m.model,prompt,stream:false}:request
    const payload=ollama?{...common,...(raw?{raw:true}:{}),think:thinking?m.effort:false,options:{temperature:m.temperature,num_predict:limit,num_ctx:m.context,num_thread:m.threads}}:{
        ...common,max_tokens:limit,temperature:m.temperature,
        ...(m.provider==='llamacpp'?{chat_template_kwargs:{enable_thinking:thinking},...(thinking?{reasoning_budget_tokens:m.thinking,thinking_budget_tokens:m.thinking}:{reasoning_effort:'none'})}:{}),
        ...(stream&&m.provider==='llamacpp'?{stream_options:{include_usage:true}}:{})
    }
    const url=request_url(m,stage)
    const res=await fetch(url,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',...(m.key?{Authorization:'Bearer '+m.key}:{})},body:JSON.stringify(payload),signal:AbortSignal.any([signal,AbortSignal.timeout(m.timeout*1000)])})
    if(!res.ok){
        const reason=(await res.text()).slice(0,500).replaceAll(m.key||'\0','[private]')
        throw new ProviderError('HTTP '+res.status+' '+reason,[408,409,425,429].includes(res.status)||res.status>=500,delay(res.headers.get('retry-after')))
    }
    const result:ResponseText={answer:'',reasoning:'',finish:'',usage:{}}
    if(!stream||res.headers.get('content-type')?.includes('application/json'))delta(result,await res.json(),ollama)
    else{
        const reader=res.body?.getReader()
        if(!reader)throw new ProviderError('Missing response body')
        const decoder=new TextDecoder()
        let buffer='',size=0
        const processLine=(line:string)=>{
            const data=line.replace(/^data:\s*/,'').trim()
            if(!data||data==='[DONE]'||data.startsWith(':')||data.startsWith('event:'))return
            delta(result,parseJson(data),ollama)
        }
        for(;;){
            const {done,value}=await reader.read()
            if(done)break
            size+=value.length
            if(size>4*1024*1024){await reader.cancel();throw new ProviderError('Response too large',false)}
            buffer+=decoder.decode(value,{stream:true})
            const parts=buffer.split(/\r?\n/);buffer=parts.pop()!
            parts.forEach(processLine)
            live(result.answer.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi,'').trim())
        }
        if(buffer.trim())processLine(buffer)
        if(!result.finish)throw new ProviderError('Provider stream ended before completion')
    }
    result.answer=result.answer.replace(/<think>([\s\S]*?)(?:<\/think>|$)/gi,(_,text:string)=>{result.reasoning+=text;return ''}).trim()
    if(!thinking)result.reasoning=''
    if(!result.answer.trim())throw new ProviderError('Empty answer. Check output and thinking limits.')
    if(structured&&!stream&&/^"(NEW|CURRENT)"$/.test(result.answer))result.answer=result.answer.slice(1,-1)
    if(result.finish==='length')throw new ProviderError('Response was truncated. Increase output limit.',false)
    return result
}
