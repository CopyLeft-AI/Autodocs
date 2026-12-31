// External
import express from 'express'
import {z} from 'zod'
// Ours
import {db,all,get,readSession,rights,secret,digest} from '../../store'
import type {Edition,Guide,Session} from '../../../shared-types/records'
import {requireThat,now} from '../../domain/errors'
import {logged,throttle} from '../access'
import {settings,origin} from '../../settings'
import {Scrubber} from '../../domain/privacy'
import {anchor,divergence,inspect_guide,new_guide,reader_copy,stale_steps} from '../../domain/guides'
import {documentText} from '../../domain/export'
import {offline} from '../../domain/offline'

const router=express.Router()
const routeId=z.string().uuid()
const text=z.string().max(50000)
const citation=z.object({
    session:routeId,revision:z.number().int(),start:z.number().nonnegative(),end:z.number().nonnegative(),
    note:z.string().optional(),event:z.string().optional(),fingerprint:z.string().length(64).optional()
})
const instruction=z.object({
    id:routeId.optional(),title:text,detail:text,reason:text,expected:text,command:text,check:text.optional(),
    requires:z.array(routeId).max(100).optional(),hints:z.array(text).max(20).optional(),
    branch:z.enum(['step','repair','alternative','prerequisite','background']),sources:z.array(citation).max(100)
})
const parameter=z.object({name:z.string().max(64),example:text,kind:z.enum(['word','port','path']),tested:z.array(text).max(64)})
const draft=z.object({
    title:z.string().trim().min(1).max(500),description:text,instructions:z.array(instruction).max(8000),
    parameters:z.array(parameter).max(100).optional(),
    omitted:z.array(z.object({title:text,command:text,reason:text,sources:z.array(citation)})).max(8000).optional()
})
const report=z.object({
    environment:z.string().trim().min(1).max(500),verdict:z.enum(['pass','fail','unknown']),note:text,
    step:z.number().int().nonnegative(),revision:z.number().int(),observation:text.optional(),recording:routeId.optional()
})
db.exec('CREATE TABLE IF NOT EXISTS reader_links(guide TEXT REFERENCES guides(id) ON DELETE CASCADE, revision INTEGER, hash TEXT UNIQUE, until INTEGER, PRIMARY KEY(guide,revision))')

/** Resolve each authorized source once per request. */
function sources(owner:string){
    const cache=new Map<string,Session>()
    return (id:string):Session|undefined=>{
        if(!cache.has(id)&&rights(id,owner)==='owner')cache.set(id,readSession(id,owner,'owner'))
        return cache.get(id)
    }
}
/** The upsert preserves links to earlier editions. Derived diagnostics are computed on read. */
function record(g:Guide):void{
    const {stale,candidates,issues,...saved}=g
    db.run('INSERT INTO guides VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE owner=excluded.owner',[g.id,g.owner,JSON.stringify(saved)])
}
/** Only the guide owner can access the draft and full attempt log. */
function resolve(id:string,user:string):Guide{
    const row=get<{data:string}>('SELECT data FROM guides WHERE id=? AND owner=?',id,user)
    requireThat(row,'Guide unavailable',404)
    return inspect_guide(JSON.parse(row.data),sources(user))
}
/** A release is immutable even while the next draft is under discussion. */
function edition(g:Guide,revision:number):Edition{
    const value=g.editions.find(e=>e.revision===revision)
    requireThat(value,'Choose an existing frozen edition',404)
    return value
}
/** Never expose the private draft, evidence links or other readers' reports. */
function shared(code:string){
    const link=get<{guide:string;revision:number;owner:string}>('SELECT l.guide,l.revision,g.owner FROM reader_links l JOIN guides g ON l.guide=g.id WHERE l.hash=? AND l.until>?',digest(code),Date.now())
    requireThat(link,'This link was withdrawn or expired',410)
    const g=resolve(link.guide,link.owner),e=edition(g,link.revision)
    requireThat(!stale_steps(e,sources(g.owner)).size,'This edition is under review',409)
    return {g,e}
}
/** Record deviations against a particular edition only. */
function attempt(g:Guide,e:Edition,who:string,body:unknown,guest=false):void{
    const v=report.parse(body)
    requireThat(v.revision===e.revision&&v.step<e.instructions.length,'Check the edition and selected step')
    requireThat(!guest||!v.recording,'A reader cannot attach an owner recording',403)
    const mask=new Scrubber(settings().terms)
    const link=v.recording?readSession(v.recording,g.owner,'owner'):undefined
    const first=link?divergence(e,link):undefined
    g.attempts.push({...v,who,at:now(),note:mask.text(v.note),environment:mask.text(v.environment),
        observation:mask.text(v.observation??''),divergence:first})
    record(g)
}

router.get('/guides',(req,res)=>{
    const p=logged(req)
    res.json(all<{id:string}>('SELECT id FROM guides WHERE owner=? ORDER BY rowid DESC',p.id).map(r=>resolve(r.id,p.id)))
})
router.post('/guides',(req,res)=>{
    const p=logged(req),s=readSession(routeId.parse(req.body.session),p.id,'owner')
    const other=req.body.other?readSession(routeId.parse(req.body.other),p.id,'owner'):undefined
    const anchors=z.array(z.object({a:routeId,b:routeId})).max(500).default([]).parse(req.body.anchors)
    let g:Guide
    try {g=new_guide(p,s,other,anchors)}
    catch(error){
        if(error instanceof RangeError){res.status(400).json({error:'The alignment refers to missing or out-of-order steps'});return}
        throw error
    }
    record(g)
    res.status(201).json(resolve(g.id,p.id))
})
router.get('/guides/:id',(req,res)=>{res.json(resolve(req.params.id,logged(req).id))})
router.get('/guides/:id/markdown',(req,res)=>{
    const g=resolve(req.params.id,logged(req).id)
    const e=Number(req.query.revision)?edition(g,Number(req.query.revision)):g
    requireThat(!stale_steps(e,sources(g.owner)).size,'Review changed sources before exporting',409)
    res.attachment(g.id+'.md').type('text/markdown').send(documentText(e.title,e.instructions,e.description))
})
router.get('/guides/:id/offline',(req,res)=>{
    const g=resolve(req.params.id,logged(req).id)
    const e=Number(req.query.revision)?edition(g,Number(req.query.revision)):g
    requireThat(!stale_steps(e,sources(g.owner)).size,'Review changed sources before exporting',409)
    res.attachment(g.id+'.html').type('html').send(offline(e))
})
router.put('/guides/:id',(req,res)=>{
    const p=logged(req),g=resolve(req.params.id,p.id)
    requireThat(req.body.revision===g.revision,'Guide edited elsewhere. Reload first.',409)
    const patch=draft.parse(req.body)
    anchor(patch.instructions,sources(p.id))
    Object.assign(g,patch,{revision:g.revision+1,author:p.name,at:now()})
    record(g);res.json(resolve(g.id,p.id))
})
router.post('/guides/:id/publish',(req,res)=>{
    const g=resolve(req.params.id,logged(req).id)
    requireThat(req.body.revision===g.revision&&!g.stale.length,'Review the current source changes before release',409)
    requireThat(!g.issues?.some(item=>item.level==='blocked'),'Resolve guide inconsistencies first',409)
    requireThat(g.instructions.length>0&&g.published!==g.revision,'Nothing new to release',409)
    const {title,description,instructions,parameters,at,revision,author}=g
    g.editions.push({title,description,instructions,parameters,at,revision,author})
    g.published=revision;record(g);res.json(g)
})
router.post('/guides/:id/attempts',(req,res)=>{
    const p=logged(req),g=resolve(req.params.id,p.id)
    attempt(g,g.revision===req.body.revision?g:edition(g,req.body.revision),p.name,req.body)
    res.json(resolve(g.id,p.id))
})
router.post('/guides/:id/link',(req,res)=>{
    const g=resolve(req.params.id,logged(req).id),e=edition(g,req.body.revision)
    if(req.body.revoke===true){
        db.run('DELETE FROM reader_links WHERE guide=? AND revision=?',[g.id,e.revision])
        res.json({url:'',until:0});return
    }
    requireThat(!stale_steps(e,sources(g.owner)).size,'Review changed evidence before sharing',409)
    const key=secret(),until=Date.now()+30*86400000
    db.run('INSERT OR REPLACE INTO reader_links VALUES(?,?,?,?)',[g.id,e.revision,digest(key),until])
    res.json({url:origin+'/read/'+key,until})
})
router.get('/read/:code',(req,res)=>{res.json(reader_copy(shared(req.params.code).e))})
router.post('/read/:code/attempts',(req,res)=>{
    throttle('attempt'+req.ip,10)
    const {g,e}=shared(req.params.code)
    attempt(g,e,'Invited reader',req.body,true)
    res.json({ok:true})
})
router.delete('/guides/:id',(req,res)=>{
    db.run('DELETE FROM guides WHERE id=? AND owner=?',[req.params.id,logged(req).id]);res.json({ok:true})
})
export default router
