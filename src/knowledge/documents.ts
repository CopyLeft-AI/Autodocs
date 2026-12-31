// External
import {z} from 'zod'
// Ours
import {all,get,db} from '../store'
import {settings} from '../settings'
import {Scrubber} from '../domain/privacy'
import {uuid,now,requireThat} from '../domain/errors'
import {catalog_document} from './catalog'
import type {DocumentInfo,DocumentVersion,Change} from '../../shared-types/search'

const read=`SELECT d.id,d.path,d.created,d.body,coalesce(c.revision,1) revision FROM documents d LEFT JOIN changes c ON c.id=d.id`
const latest=` NOT EXISTS(SELECT 1 FROM documents later WHERE later.owner=d.owner AND later.path=d.path AND later.rowid>d.rowid)`

/** Keep the most recent version of each path in normal searches. */
export function documents(user:string):DocumentInfo[] {
    return all<DocumentInfo>(`SELECT d.id,d.path,d.created,coalesce(c.revision,1) revision FROM documents d LEFT JOIN changes c ON c.id=d.id WHERE d.owner=? AND `+latest+' ORDER BY d.rowid DESC',user)
}

/** A citation may still refer to a superseded version. */
export function document(user:string,id:string):DocumentVersion {
    const row=get<DocumentVersion>(read+' WHERE d.id=? AND d.owner=?',id,user)
    requireThat(row,'Document unavailable',404)
    return row
}

/** Distinguish renames and versions by a path relative to the selected root. */
export function index_document(user:string,data:unknown):DocumentInfo {
    const v=z.object({path:z.string().trim().min(1).max(1024),body:z.string().min(1).max(5000000)}).parse(data)
    const scrub=new Scrubber(settings().terms)
    const path=scrub.text(v.path.replaceAll('\\','/'))
    requireThat(!path.includes('\0')&&!path.split('/').includes('..'),'Use a relative document name')
    const body=scrub.text(v.body)
    const prior=get<DocumentVersion>(read+' WHERE d.owner=? AND d.path=? ORDER BY d.rowid DESC LIMIT 1',user,path)
    if(prior?.body===body)return {id:prior.id,path,created:prior.created,revision:prior.revision}
    const row={id:uuid(),path,created:now(),revision:(prior?.revision??0)+1}
    db.transaction(()=>{
        if(prior)db.run('DELETE FROM passages WHERE source_id=?',[prior.id])
        db.run('INSERT INTO documents VALUES (?,?,?,?,?)',[row.id,user,path,body,row.created])
        db.run('INSERT INTO changes VALUES (?,?,?,?,?,?,?)',[row.id,user,path,row.created,prior?'edited':'created',row.revision,prior?.id??null])
        catalog_document(db,{...row,body})
    })()
    return row
}

/** Removing a file removes all text, old versions, embeddings and pointers to previous versions. */
export function remove_document(user:string,id:string):void {
    const {path,revision}=document(user,id)
    db.transaction(()=>{
        db.run('DELETE FROM documents WHERE owner=? AND path=?',[user,path])
        db.run('DELETE FROM changes WHERE owner=? AND path=?',[user,path])
        db.run('INSERT INTO changes VALUES (?,?,?,?,?,?,NULL)',[uuid(),user,path,now(),'removed',revision])
    })()
}

/** List path revisions and show meaningful additions and removals without exposing the full file. */
export function history(user:string,options:{since?:string;prefix?:string;format?:string;q?:string;limit?:number}={}):Change[] {
    const rows=all<Change>('SELECT id,created,action,path,revision,previous FROM changes WHERE owner=? AND created>=? AND instr(path,?)=1 AND instr(lower(path),lower(?))>0 ORDER BY rowid DESC LIMIT 500',user,options.since??'',options.prefix??'',options.q??'')
    return rows.filter(r=>!options.format||r.path.endsWith('.'+options.format)).slice(0,options.limit??60).map(row=>{
        if(row.previous){
            const before=new Set(document(user,row.previous).body.split('\n'))
            const after=new Set(document(user,row.id).body.split('\n'))
            row.changes=[...Array.from(before).filter(l=>!after.has(l)).map(l=>'- '+l),
                ...Array.from(after).filter(l=>!before.has(l)).map(l=>'+ '+l)].slice(0,120).map(l=>l.slice(0,1000))
        }
        return row
    })
}

/** Only explicitly configured, loopback-only processors can receive document or audio bytes. */
export function loopback(value:string|undefined):URL {
    requireThat(value,'No local processor configured',409)
    const url=new URL(value)
    requireThat(['localhost','127.0.0.1','[::1]'].includes(url.hostname)&&['http:','https:'].includes(url.protocol)&&!url.username&&!url.password,'A local processor is required',409)
    return url
}

/** Extract text from a user-selected PDF or image via the local Docling service. */
export async function convert_document(file:Buffer,name:string):Promise<string> {
    const dest=loopback(process.env.AUTODOCS_DOCLING)
    const data=new FormData()
    data.append('files',new Blob([Uint8Array.from(file)]),name.split('/').at(-1))
    data.append('to_formats','md')
    const res=await fetch(dest,{method:'POST',body:data,redirect:'error',signal:AbortSignal.timeout(55000)})
    requireThat(res.ok,'Local document conversion failed',502)
    const output=z.object({document:z.object({md_content:z.string().min(1)})}).parse(await res.json())
    return output.document.md_content
}
