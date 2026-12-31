import express from 'express'
import {z} from 'zod'
import {all,db,get,listSessions,readSession,save,for_update} from '../../store'
import {forget_analysis,interruptSession} from '../../analysis/jobs'
import {eligible,withdraw_training} from '../../analysis/training'
import {is_private,private_ranges,visible_session} from '../../domain/visibility'
import {logged} from '../access'
import {Scrubber} from '../../domain/privacy'
import {ingest,removal} from '../../ingest'
import {writeCast,layer} from '../../domain/cast'
import {edit,logChange,metadata} from '../../domain/review'
import {action_schema,revise} from '../../domain/timeline'
import {concise,requireThat,second,uuid} from '../../domain/errors'
import {settings} from '../../settings'
import type {Request} from 'express'
import type {Session} from '../../../shared-types/records'
const router=express.Router()
const mask=()=>new Scrubber(settings().terms)
router.get('/sessions',(req,res)=>{res.json(listSessions(logged(req).id))})
router.post('/sessions',(req,res)=>{
    const data=ingest(logged(req),req.body)
    res.status(data.duplicate||req.body.preview?200:201).json(data)
})
router.post('/ingest',(req,_res,next)=>{logged(req);next()},express.raw({type:'application/octet-stream',limit:'192mb'}),(req,res)=>{
    const p=logged(req)
    requireThat(Buffer.isBuffer(req.body),'A recording is required')
    const options=z.record(z.string(),z.unknown()).parse(JSON.parse(Buffer.from(req.get('x-autodocs-options')||'e30=','base64').toString('utf8')))
    const data=ingest(p,{...options,cast:req.body.toString(options.archive?'base64':'utf8')})
    res.status(options.preview||data.duplicate?200:201).json(data)
})
router.get('/sessions/:id/removal',(req,res)=>{res.json(removal(readSession(req.params.id,logged(req).id,'owner')))})
router.get('/sessions/:id',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id)
    res.set('ETag','"'+s.revision+'"').json(s)
})
router.get('/sessions/:id/cast',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id)
    const original=req.query.mode==='original',annotated=req.query.mode==='annotated'
    requireThat(!original||s.access==='owner','Only owners may retrieve originals',403)
    requireThat(!original||s.kept,'Original content unavailable. Download the cleaned version.',404)
    const file=original?get<{original:string}>('SELECT original FROM sessions WHERE id=?',s.id)?.original:writeCast(s.recording,s.title,annotated?s.notes:undefined,s.layers)
    res.attachment(s.id+'.cast').type('application/octet-stream').send(Buffer.from(file!))
})
function change(req:Request,who:string,role:'owner'|'editor'='editor'):Session{
    const s=for_update(String(req.params.id),who,role)
    const match=req.get('if-match')?.replaceAll('"','')??req.body?.revision
    requireThat(match===undefined||Number(match)===s.revision,'Another editor saved a change. Reload and compare.',409)
    requireThat(!s.live,'Wait until capture ends to edit this recording',409)
    return s
}
router.patch('/sessions/:id',(req,res)=>{
    const p=logged(req),s=change(req,p.id,'owner'),patch=metadata.parse(req.body)
    if(patch.related){
        patch.related=[...new Set(patch.related)]
        for(const id of patch.related){
            requireThat(id!==s.id,'Choose a separate recording')
            readSession(id,p.id)
        }
        patch.offsets=Object.fromEntries(patch.related.map(id=>[id,patch.offsets?.[id]??s.offsets?.[id]??0]))
    }else if(patch.offsets)requireThat(Object.keys(patch.offsets).every(id=>s.related.includes(id)),'Link the source first')
    if(patch.training)requireThat((patch.license??s.license)!=='Unspecified'&&['recorded-by-owner','consented','synthetic'].includes(patch.consent??s.consent),'Confirm license and consent first')
    if(patch.allowCloud===false&&s.allowCloud)interruptSession(s.id)
    Object.assign(s,patch);logChange(s,p.name,'Update session details')
    db.transaction(()=>{
        save(s)
        if(!eligible(s))withdraw_training(s.id)
    })()
    res.json(visible_session(s))
})
router.delete('/sessions/:id',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    interruptSession(s.id)
    db.run('DELETE FROM sessions WHERE id=?',[s.id]);res.json({ok:true})
})
/** Prevent old previews and active invitation links from revealing newly hidden content. */
function save_note(s:Session,protect:boolean):void{
    db.transaction(()=>{
        save(s)
        if(protect){
            forget_analysis(s.id)
            withdraw_training(s.id)
            db.run('DELETE FROM rooms WHERE id=?',[s.id])
        }
    })()
}
router.post('/sessions/:id/automation',(req,res)=>{
    const p=logged(req),s=change(req,p.id,'owner')
    const v=z.object({revision:z.number().int(),note:z.string(),event:z.string(),preimage:z.string().regex(/^[a-f0-9]{64}$/).optional()}).parse(req.body)
    const n=s.notes.find(n=>n.id===v.note)
    requireThat(n,'Select an annotation')
    const before=structuredClone(n)
    if(v.event){
        const step=s.steps.find(t=>t.id===v.event)
        const hidden=private_ranges(s)
        requireThat(step&&n.evidence.includes(step.id)&&!hidden(step)&&!hidden(n),'Link a visible step first')
        requireThat(n.status==='accepted'&&n.result==='success'&&n.editor,'Approve the successful result first')
        requireThat(!step.diff||v.preimage,'Select the expected starting file')
        n.automate=v.event
        n.preimage=step.diff?v.preimage:undefined
    }else{
        delete n.automate
        delete n.preimage
    }
    logChange(s,p.name,v.event?'Approve for automation':'Withdraw automation approval',before,n)
    save(s)
    res.json({revision:s.revision})
})
router.post('/sessions/:id/timeline',(req,res)=>{
    const actor=logged(req),s=change(req,actor.id)
    requireThat(req.body.revision!==undefined,'Provide the revision you reviewed',428)
    const selected=revise({s,actor,input:action_schema.parse(req.body),mask:mask()})
    save(s)
    res.json({selected,revision:s.revision})
})
router.post('/sessions/:id/notes',(req,res)=>{
    const p=logged(req),s=change(req,p.id),note=edit(s,p,req.body,mask())
    save_note(s,is_private(note))
    res.status(201).json({...visible_session(s).notes.at(-1),revision:s.revision})
})
router.patch('/sessions/:id/notes/:note',(req,res)=>{
    const p=logged(req),s=change(req,p.id),note=s.notes.find(n=>n.id===req.params.note)
    requireThat(note,'Annotation no longer exists',404)
    requireThat(!is_private(note)||s.access==='owner','Only the owner can change private intervals',403)
    const changed=edit(s,p,req.body,mask(),note)
    save_note(s,is_private(changed))
    res.json({...visible_session(s).notes.find(n=>n.id===changed.id),revision:s.revision})
})
router.delete('/sessions/:id/notes/:note',(req,res)=>{
    const p=logged(req),s=change(req,p.id),note=s.notes.find(n=>n.id===req.params.note)
    requireThat(note,'Annotation no longer exists',404)
    requireThat(!is_private(note)||s.access==='owner','Only the owner can remove privacy marks',403)
    requireThat(!s.notes.some(n=>n.parent===note.id),'Move nested notes first',409)
    s.notes=s.notes.filter(n=>n!==note);logChange(s,p.name,'Delete',note);save(s);res.json({revision:s.revision})
})
router.post('/sessions/:id/layers',(req,res)=>{
    const p=logged(req),s=change(req,p.id)
    const v=z.object({id:z.string().optional(),name:z.string().trim().min(1).max(100),color:z.string().regex(/^#[0-9a-f]{6}$/i),position:z.number().int().nonnegative().optional()}).parse(req.body)
    const track=s.layers.find(t=>t.id===v.id)??layer(v.name,v.color)
    track.name=v.name;track.color=v.color
    s.layers=s.layers.filter(t=>t.id!==track.id);s.layers.splice(v.position??s.layers.length,0,track)
    logChange(s,p.name,'Timeline: '+v.name);save(s);res.json(track)
})
router.post('/sessions/:id/questions',(req,res)=>{
    const p=logged(req),s=change(req,p.id)
    const v=z.object({text:z.string().trim().min(1).max(800),at:z.number(),options:z.array(z.string().max(512)).max(12)}).parse(req.body)
    const scrub=mask()
    requireThat(!private_ranges(s)({start:v.at,end:v.at}),'Choose a moment outside a private interval')
    s.questions.push({id:uuid(),text:scrub.text(v.text),at:second(v.at,s.duration),options:v.options.map(x=>scrub.text(x)),answer:'',by:'',deferred:false})
    logChange(s,p.name,'Ask a question');save(s);res.json(s.questions.at(-1))
})
router.patch('/sessions/:id/questions/:question',(req,res)=>{
    const p=logged(req),s=change(req,p.id)
    const q=s.questions.find(q=>q.id===req.params.question)
    requireThat(q,'Missing question',404)
    requireThat(!private_ranges(s)({start:q.at,end:q.at}),'Private question',403)
    if(req.body.answer!==undefined){
        q.answer=mask().text(concise(req.body.answer,16000));q.by=p.name;q.deferred=!!req.body.deferred
    }
    if(req.body.clip)requireThat(s.access==='owner','Only an owner can link private audio',403)
    if(req.body.clip)requireThat(get('SELECT 1 FROM resources WHERE id=? AND session=?',req.body.clip,s.id),'Missing interview clip')
    if(req.body.clip)q.clip=req.body.clip
    logChange(s,p.name,'Interview answer at '+q.at);save(s);res.json(q)
})
router.get('/sessions/:id/groups',(req,res)=>{
    const p=logged(req),s=readSession(req.params.id,p.id,'owner')
    const available=all<{name:string}>('SELECT name FROM teams t WHERE ?=1 OR EXISTS(SELECT 1 FROM members m WHERE m.team=t.name AND m.person=?) ORDER BY name',+p.admin,p.id)
    const granted=all('SELECT team,role,until FROM group_shares WHERE session=?',s.id)
    res.json({available:available.map(t=>t.name),granted})
})
router.post('/sessions/:id/groups',(req,res)=>{
    const p=logged(req),s=readSession(req.params.id,p.id,'owner')
    const v=z.object({team:z.string().min(1),role:z.enum(['viewer','editor','remove']),days:z.number().int().min(0).max(365).default(0)}).parse(req.body)
    if(v.role==='remove')db.run('DELETE FROM group_shares WHERE session=? AND team=?',[s.id,v.team])
    else{
        requireThat(p.admin||get('SELECT 1 FROM members WHERE person=? AND team=?',p.id,v.team),'Choose a group you belong to',403)
        db.run('INSERT OR REPLACE INTO group_shares VALUES (?,?,?,?)',[s.id,v.team,v.role,v.days?Date.now()+v.days*86400000:0])
    }
    res.json({ok:true})
})
router.get('/sessions/:id/shares',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    res.json(all('SELECT a.id,a.email,a.name,role,until FROM shares INNER JOIN accounts a ON a.id=person WHERE session=?',s.id))
})
router.post('/sessions/:id/shares',(req,res)=>{
    const p=logged(req),s=readSession(req.params.id,p.id,'owner')
    const v=z.object({email:z.string().email(),role:z.enum(['viewer','editor','remove']),days:z.number().int().min(0).max(365).default(0)}).parse(req.body)
    const a=get<{id:string}>('SELECT id FROM accounts WHERE email=?',v.email)
    requireThat(a&&a.id!==p.id,'Enter another workspace member’s email')
    if(v.role==='remove')db.run('DELETE FROM shares WHERE session=? AND person=?',[s.id,a.id])
    else db.run('INSERT OR REPLACE INTO shares VALUES (?,?,?,?)',[s.id,a.id,v.role,v.days?Date.now()+v.days*86400000:0])
    res.json({ok:true})
})
export default router
