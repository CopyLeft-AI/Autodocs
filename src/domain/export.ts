import type {Session,Format,Instruction} from '../../shared-types/records'
import {clock} from '../../shared-types/records'
import {requireThat} from './errors'
import {best,explainXml,propose,repairs,suppressed} from './knowledge'
import {plain,hiddenKind} from './privacy'
import {tintin_checks} from './tintin'
import {automate} from './automation'
import {write_events} from './interchange/events'

const safeLine=(s:string)=>plain(s).replace(/[\r\n]/g,' ').replace(/\\$/,'')
const label=(s:string)=>s.replace(/([<>])/g,x=>x==='<'?'&lt;':'&gt;')
const lines=(rows:unknown[])=>rows.map(v=>JSON.stringify(v)).join('\n')+'\n'
export function documentText(title:string,steps:Instruction[],mission=''):string{
    const sections:string[]=['# '+label(title),label(mission)]
    for(const [code,name] of [['prerequisite','Prerequisites'],['step','Procedure'],['alternative','Alternatives'],['repair','Troubleshooting'],['background','Background']]){
        const rows=steps.filter(s=>s.branch===code)
        if(!rows.length)continue
        sections.push('## '+name)
        for(const [idx,s] of rows.entries()){
            sections.push('### '+(idx+1)+'. '+label(s.title))
            if(s.reason)sections.push(label(s.reason))
            for(const content of [s.command,s.detail])if(content)sections.push(content.split('\n').map(l=>'    '+l).join('\n'))
            if(s.expected)sections.push('Expected observation\n\n'+s.expected.split('\n').map(l=>'    '+l).join('\n'))
            sections.push(s.sources.map(c=>'[View '+clock(c.start)+'](/sessions/'+encodeURIComponent(c.session)+'?at='+c.start+')').join(' · ')||'Author recommendation')
        }
    }
    return sections.filter(Boolean).join('\n\n')+'\n'
}
function incident(s:Session):string{
    const blocks=repairs(s).map(r=>{
        const n=best(s,r.error)
        return ['## '+clock(r.error.start)+' · '+safeLine(r.error.command),plain(r.error.output),n?.reason||'Cause unconfirmed',n?.effect,n?.fix,...r.edits.map(e=>clock(e.start)+' '+(e.diff||e.command)),r.check?'Repeated at '+clock(r.check.start)+'\n'+plain(r.check.output):'No repeated check recorded.'].filter(Boolean).join('\n\n')
    })
    return ['# '+s.title,s.mission,...blocks,...s.questions.filter(q=>q.answer&&!suppressed(s,{start:q.at,end:q.at})).map(q=>clock(q.at)+' '+q.text+'\n'+q.by+' · '+q.answer)].map(label).join('\n\n')
}
export function exportText(s:Session,format:Format):string{
    switch(format){
        case 'xml':return explainXml(s)
        case 'markdown':{
            const steps=propose(s)
            const cited=new Set(steps.flatMap(step=>step.sources.map(source=>source.note)))
            for(const note of s.notes){
                if(note.origin!=='human'||note.status==='rejected'||hiddenKind(note.kind)||suppressed(s,note)||cited.has(note.id))continue
                steps.push({title:note.text,branch:'background',command:'',detail:note.effect,reason:note.reason,expected:'',
                    sources:[{session:s.id,revision:s.revision,start:note.start,end:note.end,note:note.id}]})
            }
            return documentText(s.title,steps,s.mission)
        }
        case 'incident':return incident(s)
        case 'bash':case 'dockerfile':
            requireThat(s.notes.some(n=>n.status==='accepted'),'Review at least one step before exporting automation',409)
            return automate(s,format==='dockerfile')
        case 'jsonl':return write_events(s)
        case 'training':{
            requireThat(s.training&&['recorded-by-owner','consented','synthetic'].includes(s.consent)&&['CC0-1.0','CC-BY-4.0','Apache-2.0','MIT'].includes(s.license),'Training needs explicit permission and a supported license',403)
            const rows=s.notes.filter(n=>n.status==='accepted'&&n.editor&&!suppressed(s,n)&&!hiddenKind(n.kind)).map(n=>({
                session:s.id,license:s.license,consent:s.consent,source:s.source,revision:s.revision,
                purpose:'reviewed annotation',synthetic:s.consent==='synthetic',
                input:s.steps.filter(step=>!suppressed(s,step)&&(n.evidence.includes(step.id)||n.start===step.start)),
                original:s.history.find(h=>h.after?.id===n.id)?.after,target:n,
                history:s.history.filter(h=>h.after?.id===n.id),
                alternatives:s.notes.filter(other=>other.id!==n.id&&other.start===n.start&&!hiddenKind(other.kind)&&!suppressed(s,other))
            }))
            requireThat(rows.length,'No approved examples to export',409)
            return lines(rows)
        }
        case 'tintin':return tintin_checks(s.checks)
        default:throw new Error('Unsupported format')
    }
}
