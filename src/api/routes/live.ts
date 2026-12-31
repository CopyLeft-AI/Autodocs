import express from 'express'
import {z} from 'zod'
import {db,get,all,insert,readSession,save,digest,secret} from '../../store'
import {origin,settings} from '../../settings'
import {readCast,frame,sanitize,extract} from '../../domain/cast'
import {newSession,questions} from '../../domain/review'
import {requireThat,concise,second} from '../../domain/errors'
import {Scrubber} from '../../domain/privacy'
import {logged,throttle} from '../access'
import type {Request} from 'express'
import type {Frame,Message,Room} from '../../../shared-types/records'
interface Stream {id:string;hash:string;until:number;seq:number;bytes:number;done:number}
const router=express.Router()
const address=(key:string)=>origin+'/join/'+key
const deadline=()=>Date.now()+86400000
function lookup(id:string):Stream{
    const room=get<Stream>('SELECT * FROM rooms WHERE id=?',id)
    requireThat(room,'No such recording',404);return room
}
function guest(key:string):Stream{
    const room=get<Stream>('SELECT * FROM rooms WHERE hash=? AND until>?',digest(key),Date.now())
    requireThat(room,'This invitation has expired or been revoked.',410)
    return room
}
function owner(req:Request){
    return readSession(String(req.params.id),logged(req).id,'owner')
}
const messages=(id:string)=>all<{data:string}>('SELECT data FROM messages WHERE room=? ORDER BY id DESC LIMIT 200',id).reverse().map(v=>JSON.parse(v.data) as Message)
function message(req:Request,room:Stream,name:string):Message{
    requireThat(!room.done,'Recording ended',409)
    throttle('chat'+req.ip,45)
    const text=new Scrubber(settings().terms).text(concise(req.body.text,1500))
    requireThat(text,'Write a message')
    const at=second(req.body.at??0,31536000)
    const row={text,name,at}
    db.run('INSERT INTO messages(room,data) VALUES (?,?)',[room.id,JSON.stringify(row)])
    return row
}
function packets(id:string,cursor:number,limit:number){
    return all<{id:number;data:string}>('SELECT id,data FROM packets WHERE room=? AND id>? ORDER BY id LIMIT ?',id,cursor,limit)
}
router.post('/live',(req,res)=>{
    const p=logged(req)
    const {title,header}=z.object({title:z.string(),header:z.object({version:z.literal(2),width:z.number(),height:z.number(),timestamp:z.number().optional()})}).parse(req.body)
    const mask=new Scrubber(settings().terms)
    const s=newSession(p.id,readCast(JSON.stringify(header),mask),{title:mask.text(title),source:'Live recording'},true)
    const key=secret()
    db.transaction(()=>{
        insert(s,'',null)
        db.run('INSERT INTO rooms VALUES (?,?,?,0,0,0)',[s.id,digest(key),deadline()])
    })()
    res.status(201).json({id:s.id,url:address(key)})
})
router.post('/live/:id',(req,res)=>{
    const s=owner(req)
    const batch=z.object({seq:z.number().int().nonnegative(),frames:z.array(z.unknown()).max(8192),done:z.boolean().default(false)}).parse(req.body)
    const room=lookup(s.id)
    const fingerprint=digest(JSON.stringify(batch))
    if(batch.seq<room.seq){
        const sent=get<{fingerprint:string}>('SELECT fingerprint FROM packets WHERE room=? AND seq=?',s.id,batch.seq)
        requireThat(sent?.fingerprint===fingerprint,'That sequence already contains different data',409)
        res.json({next:room.seq});return
    }
    requireThat(!room.done&&room.seq===batch.seq,'Unexpected packet sequence',409)
    let last=get<{duration:number}>('SELECT duration FROM packets WHERE room=? ORDER BY id DESC LIMIT 1',s.id)?.duration??0
    const frames:Frame[]=batch.frames.map(row=>{const f=frame(row,last);last=f[0];return f})
    const mask=new Scrubber(settings().terms)
    const data=JSON.stringify(sanitize(frames,mask)),size=Buffer.byteLength(data)
    requireThat(room.bytes+size<=128*1024*1024&&size<=2*1024*1024,'Recording or packet too large',413)
    db.transaction(()=>{
        db.run('INSERT INTO packets(room,data,duration,seq,fingerprint) VALUES (?,?,?,?,?)',[s.id,data,last,batch.seq,fingerprint])
        db.run('UPDATE rooms SET seq=seq+1,bytes=bytes+?,done=? WHERE id=?',[size,+batch.done,s.id])
        if(batch.done){
            const items=packets(s.id,0,-1).flatMap(row=>JSON.parse(row.data) as Frame[])
            s.recording.frames=sanitize(items,mask)
            s.recording.duration=s.duration=last
            s.recording.masked=s.masked=mask.count
            s.steps=extract(s.recording);s.questions=questions(s.steps);s.live=false
            save(s)
            db.run('UPDATE rooms SET until=MIN(until,?) WHERE id=?',[Date.now()+300000,s.id])
        }
    })()
    res.json({next:room.seq+1})
})
router.get('/live/:id/messages',(req,res)=>{const s=owner(req);res.json(messages(s.id))})
router.post('/live/:id/messages',(req,res)=>{const s=owner(req);res.json(message(req,lookup(s.id),logged(req).name))})
router.post('/live/:id/link',(req,res)=>{
    const s=owner(req);requireThat(s.live,'Recording ended',409)
    const value=secret()
    db.run('UPDATE rooms SET hash=?,until=? WHERE id=?',[digest(value),req.body.revoke?0:deadline(),s.id])
    res.json({url:req.body.revoke?'':address(value)})
})
function feed(room:Stream,req:Request):Room{
    const s=readSession(room.id,get<{owner:string}>('SELECT owner FROM sessions WHERE id=?',room.id)!.owner)
    const cursor=Number(req.query.offset??0)
    requireThat(Number.isSafeInteger(cursor)&&cursor>=0,'Invalid offset')
    const rows=packets(room.id,cursor,64)
    const {width,height}=s.recording
    return {title:s.title,width,height,frames:rows.flatMap(r=>JSON.parse(r.data) as Frame[]),offset:rows.at(-1)?.id??cursor,messages:messages(room.id),ended:!!room.done&&rows.length<64}
}
router.get('/live/:id',(req,res)=>{res.json(feed(lookup(owner(req).id),req))})
router.get('/join/:key',(req,res)=>{res.json(feed(guest(req.params.key),req))})
router.post('/join/:key/messages',(req,res)=>{res.json(message(req,guest(req.params.key),'Guest · '+(concise(req.body.name,36)||'Viewer')))})
export default router
