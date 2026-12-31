import type {Request,Response,NextFunction} from 'express'
import {db,get,person,digest,secret} from '../store'
import {origin} from '../settings'
import {requireThat} from '../domain/errors'
import type {Person} from '../../shared-types/records'
const secure=origin.startsWith('https:')
export const cookieOpts={httpOnly:true,secure,sameSite:'lax' as const,path:'/'}
export function cookie(req:Request,key:string):string{
    return req.get('cookie')?.split(';').map(c=>c.trim()).find(c=>c.startsWith(key+'='))?.slice(key.length+1)??''
}
export function token(req:Request):string{
    return req.get('authorization')?.match(/^Bearer (.+)$/i)?.[1]??cookie(req,'autodocs')
}
export function logged(req:Request):Person{
    const entry=get<{person:string}>('SELECT person FROM tokens WHERE hash=? AND expires>?',digest(token(req)),Date.now())
    requireThat(entry,'Sign in to continue',401)
    return person(entry.person)
}
export function admin(req:Request):Person{
    const p=logged(req);requireThat(p.admin,'Administrator access required',403);return p
}
export function grant(id:string,res:Response){
    const value=secret(),age=14*86400000
    db.run('DELETE FROM tokens WHERE expires<=?',[Date.now()])
    db.run('INSERT INTO tokens VALUES (?,?,?)',[digest(value),id,Date.now()+age])
    res.cookie('autodocs',value,{...cookieOpts,maxAge:age})
    return {token:value,user:person(id)}
}
const attempts=new Map<string,number[]>()
export function throttle(key:string,max:number):void{
    const start=Date.now()-60000
    const list=(attempts.get(key)??[]).filter(t=>t>start)
    requireThat(list.length<max,'Too many requests. Try again in a minute.',429)
    list.push(Date.now());attempts.set(key,list)
    if(attempts.size>5000)for(const [k,v] of attempts)if(v.at(-1)!<start)attempts.delete(k)
}
export function guard(req:Request,res:Response,next:NextFunction):void{
    res.set({'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Cache-Control':'no-store'})
    if(req.method!=='GET'&&req.method!=='HEAD'){
        const source=req.get('origin')
        requireThat(!source||source===origin||(['127.0.0.1','localhost'].includes(req.hostname)&&source==='http://'+req.get('host')),'Cross-origin write refused',403)
        requireThat(req.get('sec-fetch-site')!=='cross-site','Cross-site write refused',403)
    }
    next()
}
