// Ours
import type {Job,Trace} from '../../shared-types/models'
import {Scrubber} from '../domain/privacy'

/** Cost rates are optional operator-entered estimates per million input and output tokens. */
export function cost(j:Job,t:Trace):number|undefined {
    const m=j.config[t.stage]
    if(m.inputPrice===undefined||m.outputPrice===undefined)return
    const input=t.usage.prompt_tokens??t.usage.input_tokens,output=t.usage.completion_tokens??t.usage.output_tokens
    if(!Number.isFinite(input)||!Number.isFinite(output))return
    return (input*m.inputPrice+output*m.outputPrice)/1e6
}
/** Clear raw text while keeping timing, usage and model identity for reproducibility. */
export function discard(trace:Trace):void{
    trace.prompt='';trace.answer='';trace.reasoning=''
}
/** Honor the shorter of the job and current workspace retention limits. */
export function expire(j:Job,hours:number):boolean{
    if(!j.config.keepTraces)return false
    const oldest=Date.now()-Math.min(j.config.traceHours??24,hours)*3600000
    let changed=false
    for(const t of j.traces)if(Date.parse(t.at)<=oldest&&(t.prompt||t.answer||t.reasoning)){
        discard(t);changed=true
    }
    if(changed)j.retention=hours?'expired':'cleared'
    return changed
}
/** Store only sanitized responses. Always discard raw fields on private runs. */
export function record_trace(j:Job,t:Trace,terms:string[],allowed:boolean):void{
    if(!allowed||!j.config.keepTraces||j.retention==='cleared')discard(t)
    else{
        const scrub=new Scrubber(terms)
        t.prompt=scrub.text(t.prompt)
        t.answer=scrub.text(t.answer)
        t.reasoning=scrub.text(t.reasoning)
    }
    const estimate=cost(j,t)
    if(estimate!==undefined)j.estimatedCost=(j.estimatedCost??0)+estimate
    j.traces.push(t)
}
