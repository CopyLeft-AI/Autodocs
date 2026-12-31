import express from 'express'
import {z} from 'zod'
import {db,all,get,readSession,for_update,save} from '../../store'
import {formats} from '../../../shared-types/records'
import {requireThat,uuid,concise} from '../../domain/errors'
import {logged} from '../access'
import {settings} from '../../settings'
import {Scrubber} from '../../domain/privacy'
import {exportText} from '../../domain/export'
import {packageSession,packageIssues,type AudioResource} from '../../domain/interchange'
import {jobs,start,operate,diagnostics} from '../../analysis/jobs'
import type {Session} from '../../../shared-types/records'

const router=express.Router()
router.get('/health',(_req,res)=>{res.json({ok:true})})
router.get('/ready',(_req,res)=>{
    try{
        get('SELECT 1 FROM sessions LIMIT 1')
        settings()
        res.json({ready:true})
    }catch{res.status(503).json({ready:false})}
})
router.get('/diagnostics',(req,res)=>{logged(req);res.json(diagnostics())})
router.get('/jobs',(req,res)=>{res.json(jobs(logged(req)))})
router.get('/jobs/:id',(req,res)=>{
    const job=jobs(logged(req),req.params.id)[0]
    requireThat(job,'Job not found',404)
    res.json(job)
})
router.post('/jobs/:id/:action',(req,res)=>{
    operate(req.params.id,logged(req),req.params.action);res.json({ok:true})
})
router.post('/sessions/:id/analysis',(req,res)=>{
    res.status(202).json({id:start(req.params.id,logged(req),req.body)})
})
/** A technically complete archive still requires permission to contribute. */
function consent_issues(s:Session):string[]{
    const issues:string[]=[]
    if(!['recorded-by-owner','consented','synthetic'].includes(s.consent))issues.push('Confirm permission to share this recording and the interview tracks.')
    if(!s.license.trim()||s.license==='Unspecified')issues.push('Enter the license in recording details.')
    if(!s.notes.some(n=>n.status==='accepted'&&n.editor))issues.push('Review and accept at least one annotation.')
    return issues
}
router.get('/sessions/:id/contribution',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    const clips=all<AudioResource>('SELECT id,caption,mime,speaker,role FROM resources WHERE session=?',s.id)
    res.json({issues:[...packageIssues(s,clips),...consent_issues(s)]})
})
router.get('/sessions/:id/preview/:format',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    const fmt=z.enum(['markdown','bash','dockerfile','training','incident','xml','jsonl','tintin']).parse(req.params.format)
    res.json({content:exportText(s,fmt)})
})
router.get('/sessions/:id/export/:format',(req,res)=>{
    const format=z.enum(formats).parse(req.params.format)
    const s=readSession(req.params.id,logged(req).id,['training','session'].includes(format)?'owner':'viewer')
    if(format==='session'&&req.query.draft!=='1')requireThat(!consent_issues(s).length,consent_issues(s).join(' '),409)
    const ext={markdown:'md',incident:'md',bash:'sh',dockerfile:'Dockerfile',session:'session',jsonl:'events.jsonl',training:'training.jsonl',xml:'xml',tintin:'tin'}[format]
    const bytes=format==='session'?packageSession(s,all<AudioResource>('SELECT * FROM resources WHERE session=?',s.id),req.query.draft==='1'):exportText(s,format)
    res.attachment(s.id+'.'+ext).type('application/octet-stream').send(Buffer.from(bytes))
})
router.post('/sessions/:id/audio',express.raw({type:['audio/webm','audio/ogg'],limit:'24mb'}),(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    requireThat(Buffer.isBuffer(req.body)&&req.body.length,'Upload WebM or Ogg audio')
    const id=uuid()
    db.run('INSERT INTO resources(id,session,mime,data,caption) VALUES (?,?,?,?,?)',[id,s.id,req.is('audio/webm')?'audio/webm':'audio/ogg',req.body,''])
    res.status(201).json({id})
})
router.get('/sessions/:id/audio',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    res.json(all('SELECT id,caption,mime,speaker,role FROM resources WHERE session=?',s.id))
})
router.get('/sessions/:id/audio/:clip',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    const clip=get<AudioResource>('SELECT * FROM resources WHERE session=? AND id=?',s.id,req.params.clip)
    requireThat(clip,'Missing interview audio',404)
    res.type(clip.mime).send(Buffer.from(clip.data))
})
router.patch('/sessions/:id/audio/:clip',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    const caption=new Scrubber(settings().terms).text(concise(req.body.caption,200000))
    const speaker=new Scrubber(settings().terms).text(concise(req.body.speaker,100))
    const role=z.enum(['interview','followup']).default('interview').parse(req.body.role)
    requireThat(db.run('UPDATE resources SET caption=?,speaker=?,role=? WHERE id=? AND session=?',[caption,speaker,role,req.params.clip,s.id]).changes,'Missing audio',404)
    res.json({ok:true})
})
router.delete('/sessions/:id/audio/:clip',(req,res)=>{
    const s=for_update(req.params.id,logged(req).id,'owner')
    db.transaction(()=>{
        for(const q of s.questions)if(q.clip===req.params.clip)delete q.clip
        db.run('DELETE FROM resources WHERE id=? AND session=?',[req.params.clip,s.id])
        save(s)
    })()
    res.json({ok:true})
})
export default router
