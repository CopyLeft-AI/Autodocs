import {conversationRecording} from '../../../shared-types/echo'
import express from 'express'
import {z} from 'zod'
import {db,all,get,readSession,for_update,listSessions,save} from '../../store'
import {logged} from '../access'
import {settings} from '../../settings'
import {edit} from '../../domain/review'
import {revise} from '../../domain/timeline'
import {layer,writeCast} from '../../domain/cast'
import {requireThat,Problem} from '../../domain/errors'
import {Scrubber,hiddenKind} from '../../domain/privacy'
import {private_ranges} from '../../domain/visibility'
import {rankOf,pointsFor,type AnswerKind,type GameScore} from '../../../shared-types/game'
import type {Person,Note} from '../../../shared-types/records'

const router=express.Router()
db.exec(`CREATE TABLE IF NOT EXISTS game_answers(
 person TEXT REFERENCES accounts(id) ON DELETE CASCADE,
 session TEXT REFERENCES sessions(id) ON DELETE CASCADE,
 annotationId TEXT, question TEXT, answer TEXT, points INTEGER, created INTEGER, current INTEGER,
 PRIMARY KEY(session,annotationId,question))`)

function score(id:string):GameScore{
 const row=get<Omit<GameScore,'rank'>>(`SELECT count(*) answers,coalesce(sum(points),0) points,
 coalesce(sum(CASE WHEN created>? THEN points ELSE 0 END),0) today,
 count(*) FILTER(WHERE answer IN ('split','join','create')) shaped,
 count(*) FILTER(WHERE answer='change') corrected FROM game_answers WHERE person=?`,Date.now()-86400000,id)!
 return {...row,rank:rankOf(row.points)}
}
router.get('/game',(req,res)=>{
 const id=logged(req).id
 const counts=new Map(all<{session:string;n:number}>('SELECT session,count(*) n FROM game_answers WHERE person=? GROUP BY session',id).map(r=>[r.session,r.n]))
 res.json({score:score(id),sessions:listSessions(id).filter(s=>!s.live&&s.access!=='viewer')
    .map(s=>({id:s.id,title:s.title,isOwner:s.access==='owner',answers:counts.get(s.id)??0}))})
})
router.get('/game/session/:id/recording',(req,res)=>{
 const s=readSession(req.params.id,logged(req).id,'editor')
 res.type('application/x-asciicast').send(writeCast(conversationRecording(s.recording),s.title))
})
router.get('/game/session/:id',(req,res)=>{
 const s=readSession(req.params.id,logged(req).id,'editor')
 const layers=s.layers.map((l,position)=>({id:l.id,title:l.name,position}))
 const hide=private_ranges(s)
 const annotations=s.notes.filter(n=>!hiddenKind(n.kind)&&!hide(n)&&n.status!=='rejected').map(n=>({
    id:n.id,layerId:n.layer,startMs:Math.round(n.start*1000),endMs:Math.round(n.end*1000),
    text:n.text,depth:n.goal?null:n.depth,mark:n.kind==='mistake'?'error':n.kind==='fix'?'repair':null,
    program:n.tool||null,origin:n.origin==='model'?'ai':n.origin==='human'?'human':'imported',version:s.revision
 }))
 res.json({session:{layers,annotations}})
})
router.get('/game/:id',(req,res)=>{
 const s=readSession(req.params.id,logged(req).id,'editor')
 res.json({answered:all('SELECT annotationId,question FROM game_answers WHERE session=? AND current=1',s.id)})
})
const schema=z.object({
 annotationId:z.string().optional(),expectedVersion:z.number().int().optional(),
 question:z.enum(['event','text','mark','program']).optional(),answer:z.enum(['yes','create','split','join']).optional(),
 layerId:z.string().nullish(),startMs:z.number().optional(),endMs:z.number().optional(),
 atMs:z.number().optional(),previousId:z.string().optional(),text:z.string().trim().min(1).optional(),
 program:z.string().trim().optional(),mark:z.enum(['error','repair']).nullable().optional()
})

/** Apply one review and award points once, in the same transaction as the history entry. */
function answer(actor:Person,id:string,input:unknown){
 const s=for_update(id,actor.id),hide=private_ranges(s),mask=new Scrubber(settings().terms)
 requireThat(!s.live,'Finish recording first')
 const v=schema.parse(input)
 let n:Note,kind:AnswerKind='yes'
 const question=v.answer==='create'?'event':v.question
 requireThat(question,'Missing question')
 if(v.answer==='create'){
    requireThat(v.startMs!==undefined&&v.endMs!==undefined,'Missing event range')
    const start=v.startMs/1000,end=v.endMs/1000
    requireThat(!hide({start,end}),'Choose an unprotected range',403)
    if(!s.layers.length)s.layers.push(layer('Annotations'))
    requireThat(!s.notes.some(row=>row.layer===(v.layerId??s.layers[0].id)&&row.start===start&&row.end===end),'Event already exists',409)
    n=edit(s,actor,{layer:v.layerId??s.layers[0].id,start,end,text:'Review this event'},mask)
    kind='create'
 }else{
    const existing=s.notes.find(r=>r.id===v.annotationId)
    requireThat(existing&&!hiddenKind(existing.kind)&&!hide(existing)&&existing.status!=='rejected','Annotation unavailable',404)
    requireThat(v.expectedVersion===s.revision,'Reload this recording before answering',409)
    n=existing
    if(question==='event'){
        if(v.answer==='split'||v.answer==='join'){
            kind=v.answer
            if(kind==='join')requireThat(s.notes.some(r=>r.id===v.previousId&&r.start<=n.start),'Choose the preceding event')
            revise({s,actor,mask,input:kind==='split'?{action:'split',id:n.id,at:(v.atMs??-1)/1000}:{action:'join',id:n.id,with:v.previousId!}})
            db.run("UPDATE game_answers SET current=0 WHERE session=? AND annotationId=? AND question!='event'",[id,n.id])
        }else requireThat(v.answer==='yes','Choose yes, split or join')
    }else{
        let change:Partial<Note>
        if(question==='text'&&v.text)change={text:v.text}
        else if(question==='program'&&v.program!==undefined)change={tool:v.program}
        else if(question==='mark'&&v.mark!==undefined)change={kind:v.mark==='error'?'mistake':v.mark==='repair'?'fix':['fix','mistake'].includes(n.kind)?'step':n.kind}
        else throw new Problem(400,'Invalid game answer')
        if(Object.entries(change).some(([k,value])=>n[k as keyof Note]!==value)){
            edit(s,actor,change,mask,n);kind='change'
        }
    }
 }
 if(kind!=='yes')save(s)
 const prior=get('SELECT 1 FROM game_answers WHERE session=? AND annotationId=? AND question=?',id,n.id,question)
 const points=prior?0:pointsFor(kind)
 db.run('INSERT INTO game_answers VALUES(?,?,?,?,?,?,?,1) ON CONFLICT(session,annotationId,question) DO UPDATE SET current=1',
    [actor.id,id,n.id,question,kind,points,Date.now()])
 return {points,score:score(actor.id)}
}
router.post('/game/:id',(req,res)=>{res.json(db.transaction(()=>answer(logged(req),req.params.id,req.body))())})
export default router
