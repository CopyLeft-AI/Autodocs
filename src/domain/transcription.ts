// External
import {z} from 'zod'
// Ours
import type {AudioResource} from './interchange'
import {Scrubber} from './privacy'
import {clock} from '../../shared-types/records'
import {loopback} from '../knowledge/documents'
import {requireThat} from './errors'

const output=z.object({segments:z.array(z.object({start:z.number().min(0),end:z.number().min(0),text:z.string()})).min(1)})
/** Whisper's clock belongs to the audio track. Never pass it off as terminal time. */
export async function transcript(clip:AudioResource,scrub:Scrubber):Promise<string> {
    const dest=loopback(process.env.AUTODOCS_WHISPER)
    const form=new FormData()
    form.append('file',new Blob([Uint8Array.from(clip.data)],{type:clip.mime}),'interview.'+clip.mime.split('/')[1])
    form.append('response_format','verbose_json')
    const response=await fetch(dest,{method:'POST',body:form,signal:AbortSignal.timeout(55000),redirect:'error'})
    requireThat(response.ok,'The local transcription server could not decode this recording',502)
    const {segments}=output.parse(await response.json())
    return segments.map(part=>'['+clock(part.start,true)+' --> '+clock(part.end,true)+'] '+scrub.text(part.text.trim())).join('\n')
}
