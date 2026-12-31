// External
import express from 'express'
import {z} from 'zod'
// Ours
import {db,get,all,readSession,secret,digest} from '../../store'
import {logged,throttle} from '../access'
import {requireThat,second,uuid} from '../../domain/errors'
import {private_ranges} from '../../domain/visibility'
import {Scrubber,plain} from '../../domain/privacy'
import {settings,origin} from '../../settings'
import type {ExcerptData,ExcerptGrant} from '../../../shared-types/collaboration'
import type {Session} from '../../../shared-types/records'

const router=express.Router()
const scope=z.object({start:z.number(),end:z.number(),purpose:z.string().trim().min(1).max(200),revision:z.number().int(),days:z.number().int().min(1).max(30)})
interface Record extends ExcerptGrant {source:string;owner:string}
db.exec('CREATE TABLE IF NOT EXISTS excerpts(id TEXT PRIMARY KEY, source TEXT REFERENCES sessions(id) ON DELETE CASCADE, hash TEXT UNIQUE, start REAL, end REAL, purpose TEXT, revision INTEGER, until INTEGER, request TEXT)')

/** Never expose the title, terminal history, session identifier or adjacent frames in a public excerpt. */
function project(source:Session,v:Pick<ExcerptGrant,'revision'|'start'|'end'|'purpose'>):ExcerptData{
    requireThat(!source.live&&source.revision===v.revision,'Recording changed. Create another link.',409)
    const start=second(v.start,source.duration),end=second(v.end,source.duration)
    requireThat(end>=start&&end-start<=600,'Select at most ten minutes')
    requireThat(!private_ranges(source)({start,end}),'The selection overlaps a private interval',403)
    const text=plain(source.recording.frames.filter(f=>f[0]>=start&&f[0]<=end&&f[1]==='o').map(f=>f[2]).join(''))
    requireThat(text.length>0&&text.length<=40000,'Choose a range containing up to 40,000 characters of terminal output')
    return {start,end,text,purpose:new Scrubber(settings().terms).text(v.purpose)}
}
/** A link stops working on every source revision or revocation. */
function read(code:string):{row:Record;value:ExcerptData}{
    const row=get<Record>('SELECT e.*,s.owner FROM excerpts e JOIN sessions s ON s.id=e.source WHERE e.hash=? AND e.until>?',digest(code),Date.now())
    requireThat(row,'This link was withdrawn or expired',410)
    return {row,value:project(readSession(row.source,row.owner),row)}
}
router.get('/sessions/:id/excerpts',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    res.json(all<ExcerptGrant>('SELECT id,start,end,purpose,revision,until,request FROM excerpts WHERE source=? ORDER BY rowid DESC',s.id))
})
router.post('/sessions/:id/excerpts/preview',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    res.json(project(s,scope.parse(req.body)))
})
router.post('/sessions/:id/excerpts',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    const v=scope.parse(req.body),data=project(s,v)
    const token=secret(),until=Date.now()+v.days*86400000
    db.run('INSERT INTO excerpts VALUES (?,?,?,?,?,?,?,?,?)',[uuid(),s.id,digest(token),data.start,data.end,data.purpose,s.revision,until,''])
    res.status(201).json({url:origin+'/excerpt/'+token,until})
})
router.delete('/sessions/:id/excerpts/:grant',(req,res)=>{
    const s=readSession(req.params.id,logged(req).id,'owner')
    db.run('DELETE FROM excerpts WHERE source=? AND id=?',[s.id,req.params.grant])
    res.json({ok:true})
})
router.get('/excerpt/:code',(req,res)=>{res.json(read(req.params.code).value)})
router.post('/excerpt/:code',(req,res)=>{
    throttle('excerpt'+req.ip,20)
    const {row}=read(req.params.code)
    const reason=z.string().trim().min(1).max(500).parse(req.body.text)
    requireThat(!row.request,'A message was already sent',409)
    db.run('UPDATE excerpts SET request=? WHERE id=?',[new Scrubber(settings().terms).text(reason),row.id])
    res.json({ok:true})
})
export default router
