// External
import {z} from 'zod'
// Ours
import type {ImportResult,Removal} from '../shared-types/imports'
import type {Session} from '../shared-types/records'
import {db,digest,get,guides,insert,readSession,summary,for_update,save} from './store'
import {settings} from './settings'
import {imported} from './domain/interchange'
import {visible_session,is_private} from './domain/visibility'
import {logChange} from './domain/review'
import {Scrubber,plain} from './domain/privacy'
import {requireThat} from './domain/errors'
import {forget_analysis} from './analysis/jobs'
import {withdraw_training} from './analysis/training'

const label=z.string().max(512).optional()
const upload=z.object({
    cast:z.string().min(1),title:label,source:label,project:label,license:label,consent:label,
    retainOriginal:z.boolean().default(false),archive:z.boolean().optional(),separate:z.boolean().optional(),
    layerInto:z.string().uuid().optional(),preview:z.boolean().optional()
})

db.exec('CREATE TABLE IF NOT EXISTS fingerprints(session TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,owner TEXT,fingerprint TEXT);CREATE INDEX IF NOT EXISTS find_media ON fingerprints(owner,fingerprint)')

/** Compare the replay stream independently of annotations and browser filenames. */
function fingerprint(s:Session):string {
    const {width,height,frames,duration}=s.recording
    return digest(JSON.stringify([width,height,duration,frames]))
}

/** Import only named tracks. Never graft media with another clock or assign unverified approvals. */
function add_tracks(target:Session,s:Session,author:string):void {
    requireThat(!target.live&&s.notes.length&&s.recording.frames.length,'Choose an annotated file with replay data')
    requireThat(fingerprint(s)===fingerprint(target),'The recording differs. Import it as a new recording.',409)
    const map=new Map<string,string>()
    for(const t of s.steps){
        const reference=target.steps.find(c=>c.start===t.start&&c.end===t.end&&c.command===t.command)
        if(reference)map.set(t.id,reference.id)
    }
    for(const layer of s.layers){
        if(!s.notes.some(n=>n.layer===layer.id))continue
        target.layers.push({...layer,name:s.title+' · '+layer.name})
    }
    for(const n of s.notes){
        const row={...n,origin:'import' as const,status:'pending' as const,evidence:n.evidence.flatMap(id=>map.get(id)??[])}
        target.notes.push(row)
        logChange(target,author,'Import timeline',undefined,row)
    }
    if(s.notes.some(is_private)){
        forget_analysis(target.id)
        withdraw_training(target.id)
        db.run('DELETE FROM rooms WHERE id=?',[target.id])
    }
    save(target)
}

/** A preview runs the same decoder, visibility and deduplication rules without writing any files. */
export function ingest(person:{id:string;name:string},body:unknown):ImportResult{
    const input=upload.parse(body),cfg=settings(),user=person.id
    requireThat(input.preview||!input.retainOriginal||cfg.allowOriginal,'Original retention disabled',403)
    const hash=digest(input.cast)
    const prior=get<{id:string}>('SELECT id FROM sessions WHERE owner=? AND sha=?',user,hash)
    if(!input.preview&&prior&&!input.separate&&!input.layerInto)return {...summary(readSession(prior.id,user)),duplicate:true}
    const mask=new Scrubber(cfg.terms)
    for(const key of ['project','title','source','license','consent'] as const)if(input[key])input[key]=mask.text(input[key]!)
    const {s,raw,clips}=imported(user,input,mask)
    const code=fingerprint(s)
    const match=s.recording.frames.length?get<{session:string}>('SELECT session FROM fingerprints WHERE owner=? AND fingerprint=? LIMIT 1',user,code):null
    if(input.preview){
        const safe=visible_session(s)
        return {...summary(safe),id:prior?.id??'',duplicate:!!prior,matching:match?.session,
            excerpt:plain(safe.recording.frames.filter(f=>f[1]==='o').slice(0,20).map(f=>f[2]).join('')).slice(0,400),
            warnings:s.importWarnings,hasAudio:!!clips.length,canKeep:cfg.allowOriginal,originalAvailable:!s.recording.reconstructed}
    }
    if(input.layerInto){
        const target=for_update(input.layerInto,user,'owner')
        db.transaction(()=>add_tracks(target,s,person.name))()
        return summary(target)
    }
    // A reconstructed XML or JSON recording cannot supply original asciicast bytes.
    const retain=input.retainOriginal&&!s.recording.reconstructed
    s.kept=!!retain
    db.transaction(()=>{
        insert(s,hash,retain?raw:null)
        db.run('INSERT INTO fingerprints VALUES (?,?,?)',[s.id,user,code])
        for(const c of clips)db.run('INSERT INTO resources VALUES (?,?,?,?,?,?,?,?)',[c.id,s.id,c.mime,c.data,c.caption,c.speaker??'',c.role??'interview',c.sourceId??null])
    })()
    return summary(s)
}

/** Show affected controlled copies and any guides that will lose a reference. */
export function removal(s:Session):Removal {
    const count=(table:string,field='session')=>get<{n:number}>('SELECT count(*) n FROM '+table+' WHERE '+field+'=?',s.id)?.n??0
    const affected=guides(s.owner).filter(g=>[g,...g.editions].some(e=>e.instructions.some(step=>step.sources.some(c=>c.session===s.id))))
    return {notes:s.notes.length,audio:count('resources'),grants:count('shares')+count('group_shares')+count('followups'),
        jobs:count('jobs'),guides:affected.map(g=>g.title),original:s.kept,live:s.live}
}
