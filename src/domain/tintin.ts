// Ours
import {plain} from './privacy'

/** Treat historical check descriptions as labels, never as TinTin++ expressions. */
function label(value:string):string{
    return plain(value).replace(/[^\p{L}\p{N} .,:/?=_+-]+/gu,' ').replace(/ +/g,' ').slice(0,320).trim()
}

/** Export a manual, repeatable checklist. Nothing from a recording is sent as input. */
export function tintin_checks(checks:string[]):string{
    const rows=checks.map(label).filter(Boolean)
    const show=(text:string)=>'#line ignore #showme {'+text+'}'
    const result=['#nop {AutoDocs manual checks v1}',show('AutoDocs manual checks v1. Run each check separately.')]
    if(rows.length===0)return [...result,show('No checks recorded. Add checks in session details and export again.'),''].join('\n')
    result.push(show('Use adreport to review your results. Reading this file again resets the answers.'))
    for(const [index,text] of rows.entries()){
        const id=index+1,name='adcheck'+id
        result.push('#variable {'+name+'} {pending}',
            '#alias {adpass'+id+'} {#variable {'+name+'} {pass};'+show('Check '+id+' passed')+'}',
            '#alias {adfail'+id+'} {#variable {'+name+'} {fail};'+show('Check '+id+' failed')+'}',
            '#alias {adresult'+id+'} {'+show(id+'. $'+name+' - '+text)+'}',
            show(id+'. '+text+'   adpass'+id+' / adfail'+id))
    }
    const report=rows.map((_,i)=>'adresult'+(i+1))
    // Limit line length in the TinTin++ script parser even for long checklists.
    const groups:string[]=[]
    for(let i=0;i<report.length;i+=40){
        const alias='adblock'+i
        result.push('#alias {'+alias+'} {'+report.slice(i,i+40).join(';')+'}')
        groups.push(alias)
    }
    result.push('#alias {adreport} {'+groups.join(';')+'}')
    return result.join('\n')+'\n'
}
