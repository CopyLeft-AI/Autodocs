import express from 'express'
import {z} from 'zod'
import {isIP} from 'node:net'
import {db,get,all,insert,readSession,save,digest,secret} from '../../store'
import {origin,settings} from '../../settings'
import {readCast,frame,sanitize,extract} from '../../domain/cast'
import {newSession,questions} from '../../domain/review'
import {requireThat} from '../../domain/errors'
import {Scrubber} from '../../domain/privacy'
import {logged,throttle} from '../access'
import {clear_input,enqueue_input,read_input} from './live-input'
import {clear_screen,MAX_SCREEN_BYTES,MAX_SCREEN_FRAMES,publish_screen,screen_page} from './live-screen'
import type {Request} from 'express'
import {MAX_LIVE_INPUT_BYTES,type Frame,type LiveInvitation,type Room} from '../../../shared-types/records'
interface Stream {id:string;hash:string;until:number;seq:number;bytes:number;done:number;input_cursor:number|null;output_returned:number|null}
const router=express.Router()
const deadline=()=>Date.now()+86400000
const stream=`SELECT r.*,c.cursor AS input_cursor,c.output_returned FROM rooms r LEFT JOIN room_control c ON c.room=r.id`
const controlling=(room:Stream)=>room.input_cursor!==null
const screen_epoch=(hash:string)=>Number.parseInt(hash.slice(0,13),16)
const screen_ack=(room:Stream)=>controlling(room)?{screenEpoch:screen_epoch(room.hash)}:{}
function invitation_key():string{
    let key=secret()
    // The SSH destination starts with the invitation key and must not look like an option.
    while(key.startsWith('-'))key=secret()
    return key
}
function invitation(key:string,control:boolean):LiveInvitation{
    const url=origin+'/join/'+key
    if(!control)return {url}
    const target=/^(\[[0-9a-f:.]+\]|[a-z0-9][a-z0-9.-]*)(?::([0-9]{1,5}))?$/i.exec(process.env.AUTODOCS_SSH_JOIN_ADDRESS??'')
    if(!target)return {url}
    const port=Number(target[2]??22),bracketed=target[1].startsWith('[')
    const host=bracketed?target[1].slice(1,-1):target[1]
    if(port<1||port>65535||(bracketed&&isIP(host)!==6))return {url}
    return {url,ssh:`ssh ${port===22?'':`-p ${port} `}${key}@${host}`}
}
function lookup(id:string):Stream{
    const room=get<Stream>(stream+' WHERE r.id=?',id)
    requireThat(room,'No such recording',404);return room
}
function guest(key:string):Stream{
    const room=get<Stream>(stream+' WHERE r.hash=? AND r.until>?',digest(key),Date.now())
    requireThat(room,'This invitation has expired or been revoked.',410)
    return room
}
function owner(req:Request){
    return readSession(String(req.params.id),logged(req).id,'owner')
}
function packets(id:string,cursor:number,limit:number){
    // Raw-only uploads still have an acknowledgement, but nothing to replay.
    return all<{id:number;data:string}>("SELECT id,data FROM packets WHERE room=? AND id>? AND data!='[]' ORDER BY id LIMIT ?",id,cursor,limit)
}
function screen_grid(id:string,before:number,initial:{width:number;height:number}){
    const resize=get<{size:string}>(`SELECT json_extract(event.value,'$[2]') AS size
        FROM packets p, json_each(p.data) event WHERE p.room=? AND p.seq<? AND p.data!='[]' AND json_extract(event.value,'$[1]')='r'
        ORDER BY p.seq DESC, CAST(event.key AS INTEGER) DESC LIMIT 1`,id,before)
    if(!resize)return {width:initial.width,height:initial.height}
    const [width,height]=resize.size.split('x').map(Number)
    return {width,height}
}
function raw_screen(rows:unknown[]){
    let time=0,bytes=0
    const frames=rows.map(row=>{
        const event=frame(row,time)
        requireThat(event[1]==='o'||event[1]==='r','Invalid screen event')
        time=event[0];bytes+=Buffer.byteLength(event[2])
        requireThat(bytes<=MAX_SCREEN_BYTES,'Screen packet too large',413)
        return event
    })
    return {frames,bytes}
}
function portable_output(frames:Frame[],returned=false):{frames:Frame[];returned:boolean}{
    const output=frames.map((item):Frame=>{
        const [at,kind,data]=item
        if(kind!=='o'||!data)return item
        // The live feed projects terminal output as lines. A standalone cast needs CR before LF.
        const text=data.replace(/(?<!\r)\n/g,(_match,offset:number)=>offset===0&&returned?'\n':'\r\n')
        returned=data.endsWith('\r')
        return [at,kind,text]
    })
    return {frames:output,returned}
}
router.post('/live',(req,res)=>{
    const p=logged(req)
    const {title,header,control}=z.object({title:z.string(),control:z.boolean().default(false),
        header:z.object({version:z.literal(2),width:z.number(),height:z.number(),timestamp:z.number().optional()})}).parse(req.body)
    const mask=new Scrubber(settings().terms)
    const s=newSession(p.id,readCast(JSON.stringify(header),mask),{title:mask.text(title),source:'Live recording'},true)
    const key=invitation_key(),hash=digest(key)
    db.transaction(()=>{
        insert(s,'',null)
        db.run('INSERT INTO rooms VALUES (?,?,?,0,0,0)',[s.id,hash,deadline()])
        if(control)db.run('INSERT INTO room_control(room) VALUES (?)',[s.id])
    })()
    res.status(201).json({id:s.id,...invitation(key,control),...(control?{screenEpoch:screen_epoch(hash)}:{})})
})
router.post('/live/:id',(req,res)=>{
    const s=owner(req)
    const {screen,screenReset,screenEpoch,...batch}=z.object({seq:z.number().int().nonnegative(),frames:z.array(z.unknown()).max(8192),done:z.boolean().default(false),
        screen:z.array(z.unknown()).max(MAX_SCREEN_FRAMES).optional(),screenReset:z.boolean().optional(),screenEpoch:z.number().int().nonnegative().optional()}).parse(req.body)
    const room=lookup(s.id)
    const ack=screen_ack(room)
    const fingerprint=digest(JSON.stringify(batch))
    if(batch.seq<room.seq){
        const sent=get<{fingerprint:string}>('SELECT fingerprint FROM packets WHERE room=? AND seq=?',s.id,batch.seq)
        requireThat(sent?.fingerprint===fingerprint,'That sequence already contains different data',409)
        res.json({next:room.seq,...ack});return
    }
    requireThat(!room.done&&room.seq===batch.seq,'Unexpected packet sequence',409)
    let last=get<{duration:number}>('SELECT duration FROM packets WHERE room=? ORDER BY id DESC LIMIT 1',s.id)?.duration??0
    const frames:Frame[]=batch.frames.map(row=>{const f=frame(row,last);last=f[0];return f})
    const gap=frames.some(frame=>frame[1]==='m'&&(frame[2]==='Capture paused'||frame[2]==='Private interval started'))
    const mayPublish=!batch.done&&controlling(room)&&room.until>Date.now()&&screenEpoch===ack.screenEpoch
    const reset=mayPublish&&!!(screenReset||gap)
    const screenData=mayPublish&&!reset&&screen?.length?raw_screen(screen):undefined
    const grid=reset||screenData?()=>screen_grid(s.id,batch.seq,s.recording):undefined
    const mask=new Scrubber(settings().terms)
    const cleaned=sanitize(frames,mask)
    const projected=controlling(room)?portable_output(cleaned,!!room.output_returned):{frames:cleaned,returned:false}
    const data=JSON.stringify(projected.frames),size=Buffer.byteLength(data)
    requireThat(room.bytes+size<=128*1024*1024&&size<=2*1024*1024,'Recording or packet too large',413)
    db.transaction(()=>{
        db.run('INSERT INTO packets(room,data,duration,seq,fingerprint) VALUES (?,?,?,?,?)',[s.id,data,last,batch.seq,fingerprint])
        db.run('UPDATE rooms SET seq=seq+1,bytes=bytes+?,done=? WHERE id=?',[size,+batch.done,s.id])
        if(controlling(room)&&+projected.returned!==room.output_returned)
            db.run('UPDATE room_control SET output_returned=? WHERE room=?',[+projected.returned,s.id])
        if(batch.done){
            const items=packets(s.id,0,-1).flatMap(row=>JSON.parse(row.data) as Frame[])
            s.recording.frames=portable_output(sanitize(items,mask)).frames
            s.recording.duration=s.duration=last
            s.recording.masked=s.masked=mask.count
            s.steps=extract(s.recording);s.questions=questions(s.steps);s.live=false
            save(s)
            db.run('UPDATE rooms SET until=MIN(until,?) WHERE id=?',[Date.now()+300000,s.id])
        }
    })()
    if(batch.done){clear_input(s.id);clear_screen(s.id)}
    if(grid)publish_screen(s.id,{cursor:room.seq+1,until:room.until,frames:screenData?.frames??[],bytes:screenData?.bytes??0,reset,grid})
    res.json({next:room.seq+1,...ack})
})
router.get('/live/:id/input',(req,res)=>{
    const room=lookup(owner(req).id)
    requireThat(controlling(room),'This recording is view-only',403)
    requireThat(!room.done,'Recording ended',409)
    const after=Number(req.query.after??0)
    requireThat(Number.isSafeInteger(after)&&after>=0&&after<=room.input_cursor!,'Invalid input cursor')
    res.json(read_input(room.id,after))
})
router.post('/join/:key/input',(req,res)=>{
    const room=guest(req.params.key)
    requireThat(controlling(room),'This invitation is view-only',403)
    requireThat(!room.done,'Recording ended',409)
    const {data}=z.object({data:z.string().min(1).max(MAX_LIVE_INPUT_BYTES)}).strict().parse(req.body)
    const bytes=Buffer.from(data)
    requireThat(bytes.length<=MAX_LIVE_INPUT_BYTES&&bytes.toString('utf8')===data,'Invalid terminal input')
    throttle('live-input:'+room.id,1200)
    const cursor=enqueue_input(room.id,data,()=>get<{cursor:number}>(
        'UPDATE room_control SET cursor=cursor+1 WHERE room=? RETURNING cursor',room.id)!.cursor)
    res.status(202).json({cursor})
})
router.post('/live/:id/link',(req,res)=>{
    const s=owner(req);requireThat(s.live,'Recording ended',409)
    const {revoke}=z.object({revoke:z.boolean().default(false)}).parse(req.body??{})
    const value=invitation_key()
    db.run('UPDATE rooms SET hash=?,until=? WHERE id=?',[digest(value),revoke?0:deadline(),s.id])
    clear_input(s.id)
    clear_screen(s.id)
    res.json(revoke?{url:''}:invitation(value,controlling(lookup(s.id))))
})
function feed(room:Stream,req:Request,guestView=false):Room{
    const s=readSession(room.id,get<{owner:string}>('SELECT owner FROM sessions WHERE id=?',room.id)!.owner)
    const cursor=Number(req.query.offset??0)
    requireThat(Number.isSafeInteger(cursor)&&cursor>=0,'Invalid offset')
    const limit=Number(req.query.limit??64)
    requireThat(Number.isSafeInteger(limit)&&limit>=1&&limit<=64,'Invalid packet limit')
    const {width,height}=s.recording
    const active=!room.done&&room.until>Date.now()
    const base={title:s.title,width,height,active,control:active&&controlling(room)}
    if(guestView&&base.control){
        const after=Number(req.query.screenAfter??0)
        requireThat(Number.isSafeInteger(after)&&after>=0&&after<=room.seq,'Invalid screen cursor')
        const raw=screen_page(room.id,after,limit)
        if(raw){
            const {grid,...page}=raw
            return {...base,...grid,...page,offset:cursor,ended:false,rawScreen:true}
        }
        // A restart or eviction has erased the previous transient stream.
        if(after>0){
            const screenReset=after<room.seq
            const grid=screenReset?screen_grid(room.id,room.seq,s.recording):{}
            return {...base,...grid,frames:[],offset:cursor,ended:false,rawScreen:true,screenOffset:room.seq,screenReset}
        }
    }
    const rows=packets(room.id,cursor,limit)
    return {...base,frames:rows.flatMap(r=>JSON.parse(r.data) as Frame[]),offset:rows.at(-1)?.id??cursor,ended:!!room.done&&rows.length<limit}
}
router.get('/live/:id',(req,res)=>{res.json(feed(lookup(owner(req).id),req))})
router.get('/join/:key',(req,res)=>{res.json(feed(guest(req.params.key),req,true))})
export default router
