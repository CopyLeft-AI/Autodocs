// External
import {z} from 'zod'
// Ours
import type {Note,Session} from '../../shared-types/records'
import type {Model} from '../../shared-types/models'
import {annotation,writeCast} from '../domain/cast'
import {Scrubber} from '../domain/privacy'
import {requireThat} from '../domain/errors'
import {delay,ProviderError} from './client'

const result=z.object({content:z.array(z.union([z.string(),z.record(z.string(),z.unknown())])).min(1).max(100000)})
const entry=z.object({idx:z.number().int().nonnegative(),depth:z.number().int(),summary:z.string().min(1),start:z.number().optional(),end:z.number().optional()})
/** The original synchronous API reports ordinals, sometimes without timestamps.
 * Never present ordinal alignment as an observed timestamp. */
export async function hosted(s:Session,m:Model,signal:AbortSignal,scrub:Scrubber):Promise<Note[]>{
    const body={title:s.title,content:writeCast(s.recording,s.title)}
    const res=await fetch(m.url,{method:'POST',headers:{'Content-Type':'application/json',...(m.key?{Authorization:'Bearer '+m.key}:{})},
        redirect:'error',body:JSON.stringify(body),signal:AbortSignal.any([signal,AbortSignal.timeout(m.timeout*1000)])})
    if(!res.ok)throw new ProviderError('Hosted service returned HTTP '+res.status,res.status===429||res.status>=500,delay(res.headers.get('retry-after')))
    const data=result.parse(await res.json())
    const rows=data.content.map(v=>entry.parse(typeof v==='string'?JSON.parse(v):v)).sort((a,b)=>a.idx-b.idx)
    requireThat(new Set(rows.map(r=>r.idx)).size===rows.length,'The service returned duplicate event indices')
    const notes:Note[]=[],parents:Note[]=[]
    for(const row of rows){
        const has_times=row.start!==undefined&&row.end!==undefined
        const first=has_times?row.start!:0,last=has_times?row.end!:0
        requireThat(0<=first&&first<=last&&last<=s.duration,'Hosted response lies outside this recording')
        const note=annotation('',first,last,scrub.text(row.summary))
        note.author=m.model
        note.model=m.model
        note.boundaryModel=m.model
        note.origin='model'
        note.sourceDepth=row.depth
        note.sourceId=String(row.idx)
        if(!has_times)note.reason='The hosted service returned event '+row.idx+' without times. Locate the original evidence before accepting.'
        note.depth=Math.min(parents.length,Math.max(0,parents.length+row.depth))
        note.parent=parents[note.depth-1]?.id??''
        parents.splice(note.depth,parents.length,note)
        notes.push(note)
    }
    return notes
}
