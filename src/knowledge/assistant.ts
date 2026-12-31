// External
import {z} from 'zod'
// Ours
import {readSession} from '../store'
import {document,documents,history} from './documents'
import {retrieve} from './retrieval'
import {sections,type Filters} from '../../shared-types/search'
import {requireThat} from '../domain/errors'
import {documentText} from '../domain/export'
import {propose} from '../domain/knowledge'

const size=z.number().int().min(1).max(100)
const request=z.object({
    query:z.string().max(2500),question:z.string().max(2500),k:size,limit:size,
    session_id:z.string().max(128),path_prefix:z.string().max(1024),file_type:z.string().max(32),
    path:z.string().max(1024),start_chunk:z.number().int().min(0),end_chunk:z.number().int().min(0),
    tags:z.array(z.string().max(256)).max(12),since:z.string().max(80),
    sources:z.array(z.enum(['documents','sessions','document','session'])).max(4),
    tool:z.string().max(128),semantic:z.boolean(),error:z.string().max(2500),
    command:z.string().max(2500),project:z.string().max(512)
}).partial().strict()

interface Tool {name:string;description:string;inputSchema:object;annotations:{readOnlyHint:boolean}}
/** Make machine-readable inputs from the same validation rules used by calls. */
function tool(name:string,description:string,required:string[]=[]):Tool {
    return {name,description,inputSchema:{...z.toJSONSchema(request),required},annotations:{readOnlyHint:true}}
}
export const assistant_tools=[
    tool('search','Find evidence in authorized terminal sessions and document passages.',['query']),
    tool('ask','Answer with numbered references and links to the original evidence.',['question']),
    tool('search_documents','Search the selected reference collection.',['query']),
    tool('get_document','Read a range of indexed document sections by path.',['path']),
    tool('list_recent_changes','List added, edited and removed files and a summary of changes.'),
    tool('search_events','Search commands, files and attached notes.',['query']),
    tool('how_did_i_fix','Look for a reviewed fix or a later successful check in the same recording.'),
    tool('get_file_history','Follow file edits across authorized recordings.',['path']),
    tool('generate_runbook','Draft a read-only procedure with linked terminal times.',['session_id']),
    tool('autodocs_help','Explain how to record, annotate, search, join and export without reading any personal records.')
]
const help=[
    'Record a terminal with autodocs record --output session.cast. Add --live to share redacted output with a browser.',
    'Use Import to open Asciinema files. A recording starts without an inference run. Open it and choose Analyze to run a model.',
    'Drag across the timeline to select a range. Add a note or mark it private. Interviews accept a choice or your own answer.',
    'Search for a command or error. Choose Previous fixes to find a later successful check or a reviewed correction.',
    'Use a guide to edit the instructions without changing the recording. Publish only after checking its sources.',
    'Download the clean recording, an annotated recording, or a retained original when you own it.'
]

/** The bridge never reads arbitrary paths and cannot execute commands. */
export async function run_tool(user:string,name:string,input:unknown):Promise<unknown> {
    requireThat(assistant_tools.some(t=>t.name===name),'Unknown tool')
    const data=request.parse(input??{})
    requireThat(assistant_tools.find(t=>t.name===name)!==undefined,'Unknown tool')
    const count=data.k??data.limit??10
    if(name==='autodocs_help')return help
    if(name==='get_document'){
        const row=documents(user).find(d=>d.path===data.path)
        requireThat(row,'Document unavailable',404)
        const start=data.start_chunk??0
        return {...row,start_chunk:start,chunks:sections(document(user,row.id).body).slice(start,Math.min(start+100,(data.end_chunk??start+19)+1))}
    }
    if(name==='list_recent_changes')return history(user,{since:data.since,prefix:data.path_prefix,format:data.file_type,limit:count,q:data.query})
    if(name==='generate_runbook'){
        requireThat(data.session_id,'Choose a recording')
        const s=readSession(data.session_id,user)
        return documentText(s.title,propose(s),s.mission)
    }
    const kind=name==='search_documents'?'document':name==='get_file_history'?'file':undefined
    const f:Filters={q:data.question??data.query??data.error??data.command??'',kind,
        mode:name==='ask'?'ask':name==='how_did_i_fix'?'hint':'search',
        session:data.session_id,path:data.path??data.path_prefix,format:data.file_type,tool:data.tool,tag:data.tags?.[0],
        limit:100,semantic:data.semantic,project:data.project,since:data.since}
    if(name==='ask')requireThat(data.question?.trim(),'Supply a question')
    if(name==='how_did_i_fix')requireThat(f.q?.trim(),'Supply an error or failed command')
    if(name==='get_file_history')requireThat(data.path,'Supply a file path')
    const result=await retrieve(user,f)
    const sources=data.sources?.map(s=>s.replace(/s$/,''))
    const hits=result.hits.filter(h=>{
        if(name==='search_events'&&!h.sessionId)return false
        if(sources?.length&&!sources.includes(h.sessionId?'session':'document'))return false
        if(data.tags?.some(t=>!h.tags?.includes(t)))return false
        return name!=='get_file_history'||h.path===data.path
    })
    if(name==='get_file_history')hits.sort((a,b)=>(b.created??'').localeCompare(a.created??'')||b.at-a.at)
    const cut=hits.slice(0,count)
    // An answer with hidden references is never served under a narrower filter.
    if(cut.some((h,i)=>h!==result.hits[i])||cut.length<Math.min(result.hits.length,5))result.answer=''
    return {...result,hits:cut}
}
