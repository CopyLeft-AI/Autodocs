import express from 'express'
import * as oidc from 'openid-client'
import {requireThat,uuid} from '../../domain/errors'
import {origin} from '../../settings'
import {cookie,cookieOpts,grant,throttle,admin} from '../access'
import {syncGroups} from '../../identity'
import {provider,provider_settings,update_provider} from '../../auth/providers'
import {login_url,identify,local_account} from '../../auth/signin'

const router=express.Router()
interface Attempt {provider:string;state:string;verifier:string;nonce:string;until:number;version:string}
const attempts=new Map<string,Attempt>()
router.get('/providers',(_req,res)=>{
    res.json(provider_settings().providers.filter(p=>p.enabled&&p.hasSecret).map(({id,name})=>({id,name})))
})
router.get('/admin/providers',(req,res)=>{admin(req);res.json(provider_settings())})
router.put('/admin/providers',(req,res)=>{const user=admin(req);res.json(update_provider(req.body,user.name))})
router.get('/sso/:provider/start',async(req,res)=>{
    throttle('oidc'+req.ip,20)
    const p=provider(req.params.provider),id=uuid()
    const flow={provider:p.id,version:p.version,verifier:oidc.randomPKCECodeVerifier(),nonce:oidc.randomNonce(),state:oidc.randomState(),until:Date.now()+300000}
    const url=await login_url(p,flow)
    for(const [key,a] of attempts)if(a.until<Date.now())attempts.delete(key)
    attempts.set(id,flow)
    res.cookie('signing',id,{...cookieOpts,maxAge:300000}).redirect(url.href)
})
router.get('/sso/:provider/callback',async(req,res)=>{
    const id=cookie(req,'signing'),a=attempts.get(id)
    attempts.delete(id);res.clearCookie('signing',cookieOpts)
    const p=provider(req.params.provider)
    requireThat(a&&a.until>Date.now()&&a.provider===p.id&&a.version===p.version,'Login expired. Sign in again.',401)
    const profile=await identify(p,new URL(req.originalUrl,origin),a)
    requireThat(provider(p.id).version===p.version,'The login configuration changed',401)
    const user=local_account(p,profile)
    if(process.env.LDAP_URL)await syncGroups(user)
    grant(user,res);res.redirect('/')
})
export default router
