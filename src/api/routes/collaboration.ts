// External
import express from 'express'
import {z} from 'zod'
// Ours
import {db,digest,for_update,get,readSession,save,secret} from '../../store'
import {logged,throttle} from '../access'
import {origin,settings} from '../../settings'
import {requireThat,second} from '../../domain/errors'
import {logChange} from '../../domain/review'
import {private_ranges} from '../../domain/visibility'
import {Scrubber,plain} from '../../domain/privacy'
import {transcript} from '../../domain/transcription'
import type {AudioResource} from '../../domain/interchange'
import type {Followup,Pointer} from '../../../shared-types/collaboration'
import type {Session} from '../../../shared-types/records'

const router=express.Router()
interface Grant {session:string;question:string;until:number;excerpt:number;hash:string}
db.exec(`
CREATE TABLE IF NOT EXISTS followups(
 session TEXT REFERENCES sessions(id) ON DELETE CASCADE,
 question TEXT, until INTEGER, excerpt INTEGER, hash TEXT UNIQUE, PRIMARY KEY(session,question));
CREATE TABLE IF NOT EXISTS pointers(
 session TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
 data TEXT);
`)

/** Recheck both the time range and question state on every use, including answer submission. */
function resolve_link(code:string){
    const row=get<Grant>('SELECT * FROM followups WHERE hash=? AND until>?',digest(code),Date.now())
    requireThat(row,'This question was answered or the link expired.',410)
    const record=get<{owner:string}>('SELECT owner FROM sessions WHERE id=?',row.session)
    requireThat(record,'This question is unavailable.',410)
    const s=for_update(row.session,record.owner,'owner')
    const question=s.questions.find(q=>q.id===row.question)
    requireThat(question&&!question.answer&&!private_ranges(s)({start:question.at,end:question.at}),'This question is unavailable.',410)
    return {s,question,row}
}

/** An explicit excerpt is capped and never contains a whole recording or a link back to it. */
function sample(s:Session,at:number):string {
    const step=s.steps.find(t=>t.start<=at&&at<=t.end)
    if(!step||private_ranges(s)(step))return ''
    return plain(step.command+'\n'+step.output).slice(0,600)
}

router.post('/sessions/:id/questions/:question/share',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    const q=s.questions.find(q=>q.id===req.params.question)
    requireThat(q&&!q.answer,'Choose an unanswered question')
    const data=z.object({excerpt:z.boolean(),days:z.number().int().min(1).max(30).default(2),revoke:z.boolean().default(false)}).parse(req.body)
    if(data.revoke){
        db.run('DELETE FROM followups WHERE session=? AND question=?',[s.id,q.id])
        res.json({url:'',until:0});return
    }
    const until=Date.now()+data.days*86400000
    const code=secret()
    db.run('INSERT OR REPLACE INTO followups VALUES (?,?,?,?,?)',[s.id,q.id,until,+data.excerpt,digest(code)])
    res.json({url:origin+'/answer/'+code,until})
})
router.get('/answer/:code',(req,res)=>{
    const {s,question:q,row}=resolve_link(req.params.code)
    const data:Followup={at:q.at,text:q.text,options:q.options,until:row.until,excerpt:row.excerpt?sample(s,q.at):''}
    res.json(data)
})
router.post('/answer/:code',(req,res)=>{
    throttle('reply'+req.ip,20)
    const {s,question,row}=resolve_link(req.params.code)
    const v=z.object({name:z.string().trim().min(1).max(64),answer:z.string().trim().min(1).max(16000)}).parse(req.body)
    const mask=new Scrubber(settings().terms)
    question.answer=mask.text(v.answer)
    question.by='Invited guest · '+mask.text(v.name)
    question.deferred=false
    logChange(s,question.by,'Answered follow-up at '+question.at)
    db.transaction(()=>{
        requireThat(db.run('DELETE FROM followups WHERE hash=?',[row.hash]).changes,'Link already used',410)
        save(s)
    })()
    res.json({ok:true})
})
router.get('/sessions/:id/pointer',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id)
    const row=get<{data:string}>('SELECT data FROM pointers WHERE session=?',s.id)
    const info:Pointer|undefined=row?JSON.parse(row.data):undefined
    res.json(info&&info.updated>Date.now()-3600000?info:null)
})
router.post('/sessions/:id/pointer',(req,res)=>{
    const p=logged(req),s=readSession(req.params.id,p.id,'editor')
    const v=z.object({at:z.number(),play:z.boolean(),note:z.string().max(512)}).parse(req.body)
    const previous=get<{data:string}>('SELECT data FROM pointers WHERE session=?',s.id)
    const value:Pointer={at:second(v.at,s.duration),play:v.play,note:new Scrubber(settings().terms).text(v.note),author:p.name,updated:Date.now(),serial:previous?JSON.parse(previous.data).serial+1:1}
    db.run('INSERT OR REPLACE INTO pointers VALUES (?,?)',[s.id,JSON.stringify(value)])
    res.json(value)
})
router.post('/sessions/:id/audio/:clip/transcribe',async(req,res)=>{
    const p=logged(req),s=readSession(req.params.id,p.id,'owner')
    const clip=get<AudioResource>('SELECT * FROM resources WHERE id=? AND session=?',req.params.clip,s.id)
    requireThat(clip,'Missing interview audio',404)
    const caption=await transcript(clip,new Scrubber(settings().terms))
    requireThat(get('SELECT 1 FROM resources WHERE id=? AND session=?',clip.id,s.id),'This clip was removed',409)
    res.json({caption})
})
export default router
