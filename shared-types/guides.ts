// Ours
import type {GuideEvidence,Edition,Instruction,Parameter} from './records'

/** These are example values from recordings, never proof that every substituted value works. */
export function valid_parameter(p:Parameter,v:string):boolean{
    if(p.kind==='port')return /^[0-9]+$/.test(v)&&Number(v)>0&&Number(v)<65536
    if(p.kind==='path')return /^\/?[\w./-]+$/.test(v)&&!v.split('/').includes('..')
    return /^[\w.-]+$/.test(v)
}

/** Replacements are explicit and shown as text. Never send a rendered command to a shell. */
export function substitute(step:Instruction,parameters:Parameter[],values:Record<string,string>):Instruction {
    const next={...step}
    for(const field of ['title','command','detail','reason','expected','check'] as const){
        if(!next[field])continue
        next[field]=next[field]!.replace(/\{\{([A-Za-z]\w*)\}\}/g,(token,name:string)=>{
            const p=parameters.find(item=>item.name===name)
            const selected=p?values[name]??p.example:''
            return p&&valid_parameter(p,selected)?selected:token
        })
    }
    return next
}

/** Report contradictory instructions and missing dependencies where an author can fix them. */
export function audit_guide(edition:Edition):GuideEvidence[]{
    const issues:GuideEvidence[]=[]
    const previous=new Set<string>()
    const declared=new Set<string>()
    for(const variable of edition.parameters??[]){
        if(declared.has(variable.name)||!/^[a-zA-Z]\w*$/.test(variable.name)||!valid_parameter(variable,variable.example))
            issues.push({instruction:'Parameters',message:'Invalid or repeated parameter '+variable.name,level:'blocked'})
        declared.add(variable.name)
    }
    const checks=new Map<string,string>()
    for(const [index,step] of edition.instructions.entries()){
        const instruction=step.title||'Step '+(index+1)
        const block=(message:string):void=>{issues.push({instruction,message,level:'blocked'})}
        if(!step.title.trim())block('Write an instruction')
        if(step.id&&previous.has(step.id))block('This step appears more than once')
        if(step.requires?.some(id=>!previous.has(id)))block('A required step is missing or comes later')
        if(step.id)previous.add(step.id)
        const prose=[step.title,step.command,step.detail,step.expected,step.check,step.reason].join('\n')
        for(const tag of prose.matchAll(/\{\{([A-Za-z]\w*)\}\}/g))if(!declared.has(tag[1]))block('Define '+tag[0]+' or supply a value')
        if(step.branch!=='step')continue
        if(step.check&&step.expected){
            if(checks.has(step.check)&&checks.get(step.check)!==step.expected)block('This check has contradictory expected results')
            checks.set(step.check,step.expected)
        }
        if(!step.expected&&!step.check)issues.push({instruction,message:'Describe how the reader can check this step',level:'review'})
    }
    return issues
}
