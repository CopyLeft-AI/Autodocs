// External
import express from 'express'
import {z} from 'zod'
// Ours
import {db,get,listSessions,readSession,summary} from '../../store'
import {ingest} from '../../ingest'
import {requireThat} from '../../domain/errors'
import {plain} from '../../domain/privacy'
import {xml} from '../../domain/cast'
import {logged} from '../access'
import type {Job} from '../../../shared-types/models'
import type {Person,Session,Note} from '../../../shared-types/records'
import {jobs,operate,start,wait_for_job,interruptSession} from '../../analysis/jobs'
import {settings,visible,configure} from '../../settings'

const router=express.Router()
const input=z.object({title:z.string().trim().min(1),content:z.string().min(1),durationSeconds:z.number().int().nonnegative().optional(),jobId:z.string().max(120).optional(),parallelRequests:z.number().int().positive().optional(),analyze:z.boolean().default(false),rules:z.boolean().default(false)})
db.exec('CREATE TABLE IF NOT EXISTS old_jobs(person TEXT, name TEXT, job TEXT REFERENCES jobs(id) ON DELETE CASCADE, PRIMARY KEY(person,name))')

/** Project into the old ordinal contract without inventing terminal content. */
function lines(s:Session,notes:Note[]):string[]{
    const rows=notes.filter(n=>n.status!=='rejected')
    return rows.map((n,idx)=>{
        const source=s.steps.filter(step=>n.evidence.includes(step.id))
        const original=source.map(step=>'<event start="'+step.start+'" end="'+step.end+'"><user_input>'+xml(step.command)+'</user_input><system_output>'+xml(plain(step.output))+'</system_output></event>').join('\n')
        const depth=n.sourceDepth??(idx?rows[idx-1].depth-n.depth:-1)
        return JSON.stringify({idx,depth,summary:n.text,start:n.start,end:n.end,original:original||null})
    })
}
/** Legacy browser payload. Only permission-filtered content can enter old clients. */
function browser_row(s:Session){
    return {...summary(s),durationSeconds:Math.ceil(s.duration),content:JSON.stringify(lines(s,s.notes).map(l=>JSON.parse(l)))}
}
/** Map a caller's old job identifier within that account only. */
function get_job(p:Person,id:string):Job{
    const ref=get<{job:string}>('SELECT job FROM old_jobs WHERE name=? AND person=?',id,p.id)
    const result=jobs(p,ref?.job??id)[0]
    requireThat(result,'Analysis unavailable',404)
    return result
}
/** The two dependent stages cannot be parallelized within a scan. */
function legacy_job(p:Person,id:string){
    const j=get_job(p,id)
    const stage=(name:string,current:number,total:number)=>({id:name,label:name,current,total,
        estimated:name==='annotate'&&j.scanned<j.total,status:current===total&&total?'completed':current?'running':'pending'})
    const status=j.state==='complete'?'completed':j.state==='waiting'?'queued':j.state
    return {id,status,title:j.title,createdAt:j.created,percent:j.state==='complete'?100:Math.min(99,Math.floor(50*(j.scanned+j.written)/Math.max(1,j.total))),
        parallelRequests:1,etaSeconds:j.eta,nextRetryAt:j.next?new Date(j.next).toISOString():null,error:j.error||null,
        resources:j.usage,stages:[stage('boundaries',j.scanned,j.total),stage('annotate',j.written,j.events)],
        timeline:j.log.map(message=>({message})),
        result:j.state==='complete'?{title:j.title,content:lines(readSession(j.session,p.id),j.preview)}:null}
}
/** The explicit synchronous endpoint requests inference. Normal uploads remain unprocessed. */
async function synchronous(p:Person,id:string,rules:boolean,res:express.Response){
    const job=start(id,p,{rules})
    const controller=new AbortController()
    const close=()=>controller.abort()
    res.once('close',close)
    try{
        const result=await wait_for_job(job,p,controller.signal)
        requireThat(result.state==='complete',result.error||'Analysis is '+result.state,409)
        return {title:result.title,content:lines(readSession(id,p.id),result.preview)}
    }finally{res.off('close',close)}
}
router.post('/legacy',async(req,res)=>{
    const p=logged(req),v=input.parse(req.body)
    const s=ingest(p,{title:v.title,cast:v.content})
    res.json(await synchronous(p,s.id,v.rules,res))
})
router.get('/legacy/health',(_req,res)=>{res.json({status:'ok'})})
router.get('/legacy/config',(req,res)=>{res.json(visible(settings(),logged(req).configure))})
router.put('/legacy/config',(req,res)=>{
    requireThat(logged(req).configure,'Settings access required',403)
    res.json(configure(req.body))
})
router.post('/legacy/jobs',(req,res)=>{
    const p=logged(req),v=input.parse(req.body)
    const name=v.jobId??crypto.randomUUID()
    requireThat(!get('SELECT 1 FROM old_jobs WHERE person=? AND name=?',p.id,name),'Job already exists',409)
    const s=ingest(p,{title:v.title,cast:v.content})
    const job=start(s.id,p,{rules:v.rules})
    db.run('INSERT INTO old_jobs VALUES (?,?,?)',[p.id,name,job])
    res.status(202).json(legacy_job(p,name))
})
router.get('/legacy/jobs/:id',(req,res)=>{res.json(legacy_job(logged(req),req.params.id))})
router.post('/legacy/jobs/:id/:action',(req,res)=>{
    const p=logged(req)
    operate(get_job(p,req.params.id).id,p,req.params.action)
    res.json(legacy_job(p,req.params.id))
})
router.delete('/legacy/jobs/:id',(req,res)=>{
    const p=logged(req)
    operate(get_job(p,req.params.id).id,p,'delete')
    res.json({deleted:true})
})
router.get('/terminal-sessions',(req,res)=>{
    const p=logged(req)
    res.json({terminalSessions:listSessions(p.id).filter(s=>s.access==='owner').map(s=>browser_row(readSession(s.id,p.id)))})
})
router.get('/terminal-sessions/shared',(req,res)=>{
    const p=logged(req)
    res.json({terminalSessions:listSessions(p.id).filter(s=>s.access!=='owner').map(s=>browser_row(readSession(s.id,p.id)))})
})
router.get('/terminal-sessions/:id',(req,res)=>{res.json({terminalSession:browser_row(readSession(req.params.id,logged(req).id))})})
router.post('/terminal-sessions',async(req,res)=>{
    const p=logged(req),v=input.parse(req.body)
    const s=ingest(p,{title:v.title,cast:v.content})
    if(v.analyze)await synchronous(p,s.id,v.rules,res)
    res.status(201).json({terminalSession:browser_row(readSession(s.id,p.id))})
})
router.post('/terminal-sessions/share',(req,res)=>{
    const p=logged(req),v=z.object({terminalSessionId:z.string(),targetUserId:z.string().optional(),email:z.string().optional(),targetEmail:z.string().optional()}).parse(req.body)
    const s=readSession(v.terminalSessionId,p.id,'owner')
    const user=get<{id:string}>('SELECT id FROM accounts WHERE id=? OR email=? LIMIT 1',v.targetUserId??'',v.email??v.targetEmail??'')
    requireThat(user&&user.id!==p.id,'Unknown recipient',404)
    db.run("INSERT OR REPLACE INTO shares VALUES (?,?,'viewer',0)",[s.id,user.id])
    res.json({message:'Session shared'})
})
router.delete('/terminal-sessions/:id',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    interruptSession(s.id)
    db.run('DELETE FROM sessions WHERE id=?',[s.id])
    res.json({message:'Session deleted'})
})
export default router
