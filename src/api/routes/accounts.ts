import express from 'express'
import {z} from 'zod'
import {all,db,get,person,digest,secret} from '../../store'
import {admin,cookieOpts,grant,logged,throttle,token} from '../access'
import {configure,settings,visible,undo_settings,local,selected} from '../../settings'
import {purge_traces} from '../../analysis/jobs'
import {infer} from '../../analysis/client'
import {prompt} from '../../analysis/prompts'
import {requireThat,uuid} from '../../domain/errors'
import {syncGroups} from '../../identity'
const router=express.Router()
db.exec('CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,hash TEXT UNIQUE REFERENCES tokens(hash) ON DELETE CASCADE,label TEXT NOT NULL)')
router.get('/devices',(req,res)=>{
    const p=logged(req)
    res.json(all('SELECT id,label,expires FROM devices JOIN tokens USING(hash) WHERE person=? AND expires>? ORDER BY expires DESC',p.id,Date.now()))
})
router.post('/devices',(req,res)=>{
    const p=logged(req)
    requireThat(!get('SELECT 1 FROM devices WHERE hash=?',digest(token(req))),'Open your account in a browser to add a device',403)
    throttle('device'+p.id,12)
    const v=z.object({label:z.string().trim().min(1).max(80),days:z.number().int().min(1).max(90)}).parse(req.body)
    const key=secret(),hash=digest(key),expires=Date.now()+v.days*86400000
    db.transaction(()=>{
        db.run('INSERT INTO tokens VALUES (?,?,?)',[hash,p.id,expires])
        db.run('INSERT INTO devices VALUES (?,?,?)',[uuid(),hash,v.label])
    })()
    res.status(201).json({token:key,expires})
})
router.delete('/devices/:id',(req,res)=>{
    const p=logged(req)
    db.run('DELETE FROM tokens WHERE person=? AND hash IN (SELECT hash FROM devices WHERE id=?)',[p.id,req.params.id])
    res.json({ok:true})
})
/** Legacy bcryptjs credentials use only the first 72 bytes. */
function verify_password(password:string,hash:string):Promise<boolean>{
    return Bun.password.verify(hash.startsWith("$2")?Buffer.from(password).subarray(0,72):password,hash)
}
const login=z.object({email:z.string().trim().email().toLowerCase(),password:z.string().min(1).max(256)})
const signup=login.extend({name:z.string().trim().min(1).max(80),password:z.string().min(10).max(256)})
export interface Account {id:string;name:string;email:string;hash:string|null;oidc:string|null}
router.post('/signup',async(req,res)=>{
    throttle('signup'+req.ip,10)
    const input=signup.parse(req.body),id=uuid()
    const hash=await Bun.password.hash(input.password,'argon2id')
    db.transaction(()=>{
        const first=!get('SELECT 1 FROM accounts LIMIT 1')
        requireThat(first||process.env.AUTODOCS_SIGNUP!=='closed','Contact the workspace administrator',403)
        requireThat(!get('SELECT 1 FROM accounts WHERE email=?',input.email),'This email is already in use',409)
        db.run('INSERT INTO accounts (id,name,email,hash,admin) VALUES (?,?,?,?,?)',[id,input.name,input.email,hash,Number(first)])
    })()
    res.status(201).json(grant(id,res))
})
router.post('/login',async(req,res)=>{
    throttle('login'+req.ip,30)
    const input=login.parse(req.body)
    const row=get<Account>('SELECT * FROM accounts WHERE email=?',input.email)
    requireThat(row?.hash&&await verify_password(input.password,row.hash),'Email or password is incorrect',401)
    res.json(grant(row.id,res))
})
router.get('/me',(req,res)=>{res.json(logged(req))})
router.post('/logout',(req,res)=>{
    db.run('DELETE FROM tokens WHERE hash=?',[digest(token(req))])
    res.clearCookie('autodocs',cookieOpts).json({ok:true})
})
router.patch('/me',async(req,res)=>{
    const p=logged(req),input=signup.partial().extend({current:z.string().max(256).optional()}).parse(req.body)
    const row=get<Account>('SELECT * FROM accounts WHERE id=?',p.id)!
    let hash=row.hash
    if(input.password||input.email){
        requireThat(!row.oidc&&hash&&input.current&&await verify_password(input.current,hash),'Confirm your current password or use your identity provider',403)
        if(input.password)hash=await Bun.password.hash(input.password,'argon2id')
        if(input.email)requireThat(!get('SELECT 1 FROM accounts WHERE email=? AND id<>?',input.email,p.id),'Email in use',409)
    }
    requireThat(db.run('UPDATE accounts SET name=?,email=?,hash=? WHERE id=? AND hash IS ?',[input.name??row.name,input.email??row.email,hash,p.id,row.hash]).changes,'Account changed. Reload.',409)
    if(hash!==row.hash)db.run('DELETE FROM tokens WHERE person=? AND hash<>?',[p.id,digest(token(req))])
    res.json(person(p.id))
})
router.get('/settings',(req,res)=>{const p=logged(req);res.json(visible(settings(),p.configure))})
router.put('/settings',(req,res)=>{
    requireThat(logged(req).configure,'Settings access required',403)
    const config=configure(req.body)
    purge_traces()
    res.json(config)
})
router.post('/settings/restore',(req,res)=>{
    requireThat(logged(req).configure,'Settings access required',403)
    const config=undo_settings()
    purge_traces()
    res.json(config)
})
router.post('/settings/ssh',async(req,res)=>{
    requireThat(logged(req).configure,'Settings access required',403)
    throttle('ssh'+req.ip,10)
    const {stage,profile}=z.object({stage:z.enum(['boundaries','annotate']),profile:z.string().uuid().optional()}).parse(req.body)
    const {connection}=await import('../../auth/inference-vault')
    const {check_ssh}=await import('../../analysis/ssh')
    const target=connection(selected(settings(),stage,profile))
    res.json({message:await check_ssh(target,AbortSignal.timeout(300000))})
})
router.post('/settings/try',(req,res,next)=>{
    requireThat(logged(req).configure,'Settings access required',403)
    throttle('sample'+req.ip,10)
    next()
},async(req,res)=>{
    const cfg=settings()
    const stage=z.enum(['boundaries','annotate']).parse(req.body.stage)
    const m=selected(cfg,stage,z.string().uuid().optional().parse(req.body.profile))
    requireThat(m.provider!=='rules'&&m.provider!=='legacy','Select a chat or completion provider first')
    requireThat(local(m)||cfg.allowCloud||(m.provider==='ssh'&&process.env.AUTODOCS_STRICT!=='1'),'Remote processing is disabled',403)
    const opt={boundaryModel:cfg.boundaries.model,annotateModel:cfg.annotate.model,allowThinking:false,summaryWordLimit:30,rules:false}
    const sample={id:'sample',command:'pwd',output:'/example',start:0,end:1,exit:0}
    const query=prompt(stage,m,opt,[],[sample],cfg.sharedPrefix)
    const response=await infer(m,stage,query,opt,AbortSignal.timeout(m.provider==='ssh'?720000:45000),()=>{})
    res.json({model:m.model,answer:response.answer.slice(0,2000)})
})
router.get('/admin',(req,res)=>{
    admin(req)
    const users=all<{id:string;name:string;email:string;admin:number;configure:number}>('SELECT id,name,email,admin,configure FROM accounts')
    const teams=all<{name:string;admin:number;configure:number;remote:string}>('SELECT * FROM teams')
    res.json({users,teams:teams.map(team=>({...team,members:all<{person:string}>('SELECT person FROM members WHERE team=?',team.name).map(m=>m.person)})),ldap:!!process.env.LDAP_URL})
})
const rights=z.object({admin:z.boolean(),configure:z.boolean()})
router.put('/admin/users/:id',(req,res)=>{
    const p=admin(req),input=rights.parse(req.body)
    requireThat(p.id!==req.params.id||input.admin,'Keep your own administrator account')
    db.run('UPDATE accounts SET admin=?,configure=? WHERE id=?',[+input.admin,+input.configure,req.params.id])
    res.json(person(req.params.id))
})
router.put('/admin/groups',(req,res)=>{
    admin(req)
    const v=rights.extend({name:z.string().trim().min(1).max(128),remote:z.string().max(512).default(''),members:z.array(z.string())}).parse(req.body)
    db.transaction(()=>{
        db.run('INSERT INTO teams VALUES (?,?,?,?) ON CONFLICT(name) DO UPDATE SET admin=excluded.admin,configure=excluded.configure,remote=excluded.remote',[v.name,+v.admin,+v.configure,v.remote])
        db.run('DELETE FROM members WHERE team=?',[v.name])
        if(!v.remote)for(const id of new Set(v.members))db.run('INSERT INTO members VALUES (?,?)',[v.name,id])
    })()
    res.json({ok:true})
})
router.delete('/admin/groups/:name',(req,res)=>{
    admin(req);db.run('DELETE FROM teams WHERE name=?',[req.params.name]);res.json({ok:true})
})
router.post('/admin/sync',async(req,res)=>{admin(req);res.json({count:await syncGroups()})})
export default router
