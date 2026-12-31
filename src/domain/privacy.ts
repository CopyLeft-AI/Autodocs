/** Stable pseudonyms within one import. Never persist the substitution dictionary. */
export class Scrubber{
    private seen = new Map<string,string>()
    count=0
    constructor(private terms:string[]=[]){}
    private replace(value:string):string{
        if(!value || /^\[PRIVATE_\d+\]$/.test(value))return value
        this.count++
        const label=this.seen.get(value)??'[PRIVATE_'+(this.seen.size+1)+']'
        this.seen.set(value,label)
        return label
    }
    text(input:string):string{
        let text=input.replace(/\x1b\]52;[^\x07\x1b]*(?:\x07|\x1b\\)?/g,'')
        for(const term of this.terms)if(term)text=text.replaceAll(term,v=>this.replace(v))
        return text.replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g,v=>this.replace(v))
            .replace(/((?:password|passwd|secret|access[_-]?token|api[_-]?key|token|authorization|--password)\s*['"]?\s*(?:[:=]\s*|\s+)(?:bearer\s+)?)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s;&]+))/ig,(_,p,a,b,c)=>p+this.replace(a??b??c))
            .replace(/(https?:\/\/[^/\s:]+:)([^@\s]+)@/gi,(_,p,v)=>p+this.replace(v)+'@')
            .replace(/\b(?:sk-[a-zA-Z0-9_-]{18,}|gh[pousr]_[a-zA-Z0-9_]{20,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{8,}\.[\w-]+\.[\w-]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+)\b/g,v=>this.replace(v))
    }
}
export const hiddenKind=(kind:string)=>['password','passwordAgain','secret'].includes(kind)
/** Strip control sequences in search labels and plain-text exports. */
export const plain=(s:string)=>s.replace(/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|.)/g,'').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'').trim()
