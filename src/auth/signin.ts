// External
import * as oidc from 'openid-client'
import {z} from 'zod'
// Ours
import {db,get} from '../store'
import {requireThat,uuid} from '../domain/errors'
import {origin} from '../settings'
import type {IdentityPolicy} from '../../shared-types/providers'
import type {provider} from './providers'

interface Flow {verifier:string;nonce:string;state:string}
interface Identity {subject:string;email:string;name:string;verified?:boolean}
type Service=ReturnType<typeof provider>
const callback=(p:IdentityPolicy)=>origin+'/api/sso/'+p.id+'/callback'
const oauth=(id:string)=>id==='discord'||id==='github'
/** Discover OpenID endpoints. Keep the two non-OpenID OAuth adapters fixed to their services. */
export async function login_url(p:Service,flow:Flow):Promise<URL>{
    const challenge=await oidc.calculatePKCECodeChallenge(flow.verifier)
    const base={redirect_uri:callback(p),state:flow.state,code_challenge:challenge,code_challenge_method:'S256'}
    if(oauth(p.id)){
        const url=new URL(p.id==='github'?'https://github.com/login/oauth/authorize':'https://discord.com/oauth2/authorize')
        url.search=new URLSearchParams({...base,scope:p.id==='github'?'read:user user:email':'identify email',client_id:p.clientId,response_type:'code'}).toString()
        return url
    }
    const server=await oidc.discovery(new URL(p.issuer),p.clientId,p.secret)
    return oidc.buildAuthorizationUrl(server,{...base,scope:'openid email profile',nonce:flow.nonce})
}
/** Only the two documented authorization servers receive their credentials. */
async function oauth_profile(p:Service,url:URL,flow:Flow):Promise<Identity>{
    const gh=p.id==='github'
    const code=url.searchParams.get('code')
    requireThat(code&&url.searchParams.get('state')===flow.state,'Sign-in could not be verified',401)
    const result=await fetch(gh?'https://github.com/login/oauth/access_token':'https://discord.com/api/oauth2/token',{
        method:'POST',redirect:'error',headers:{Accept:'application/json'},signal:AbortSignal.timeout(12000),
        body:new URLSearchParams({client_id:p.clientId,client_secret:p.secret,code,redirect_uri:callback(p),grant_type:'authorization_code',code_verifier:flow.verifier})
    })
    requireThat(result.ok,'The identity provider refused sign-in',401)
    const response=await result.json() as {access_token?:string}
    requireThat(response.access_token,'No identity grant was returned',401)
    const options:RequestInit={redirect:'error',headers:{Accept:'application/json','User-Agent':'AutoDocs',Authorization:'Bearer '+response.access_token},signal:AbortSignal.timeout(12000)}
    const res=await fetch(gh?'https://api.github.com/user':'https://discord.com/api/users/@me',options)
    requireThat(res.ok,'Cannot load this identity',401)
    const profile=await res.json() as {id:string|number;name?:string;login?:string;username?:string;email?:string;verified?:boolean}
    requireThat(profile.id,'The provider did not return an identity',401)
    let email=profile.email,verified=profile.verified
    if(gh){
        const emails=await fetch('https://api.github.com/user/emails',options)
        requireThat(emails.ok,'Grant access to a verified primary email',401)
        const list=await emails.json() as {primary:boolean;email:string;verified:boolean}[]
        const primary=list.find(v=>v.primary)
        email=primary?.email;verified=primary?.verified
    }
    requireThat(email&&verified,'A verified email is required',401)
    return {subject:String(profile.id),email,verified,name:profile.name||profile.login||profile.username||email}
}
/** Match state and nonce, verify the ID token and, if needed, retrieve the subject's email. */
export async function identify(p:Service,url:URL,flow:Flow):Promise<Identity>{
    if(oauth(p.id))return oauth_profile(p,url,flow)
    const config=await oidc.discovery(new URL(p.issuer),p.clientId,p.secret)
    const grant=await oidc.authorizationCodeGrant(config,url,{expectedState:flow.state,expectedNonce:flow.nonce,pkceCodeVerifier:flow.verifier,idTokenExpected:true})
    const claims=grant.claims()
    requireThat(claims?.sub,'A verified identity is required',401)
    const profile=claims.email?claims:await oidc.fetchUserInfo(config,grant.access_token,claims.sub)
    return {subject:claims.sub,email:String(profile.email||''),name:String(profile.name||profile.email||''),verified:typeof profile.email_verified==='boolean'?profile.email_verified:undefined}
}
/** Domain allow-lists and policy are enforced on returning accounts too. */
export function local_account(provider:IdentityPolicy,identity:Identity):string{
    requireThat(identity.verified===true||identity.verified===undefined&&provider.trustEmail,'A verified email is required',401)
    const email=z.string().email().toLowerCase().parse(identity.email)
    requireThat(!provider.domains.length||provider.domains.includes(email.split('@')[1]),'This email domain is not allowed',403)
    const subject=JSON.stringify([provider.issuer,identity.subject])
    const linked=get<{id:string;email:string}>('SELECT id,email FROM accounts WHERE oidc=?',subject)
    if(linked){
        requireThat(linked.email===email,'Directory email changed. Contact the administrator.',403)
        return linked.id
    }
    const original=get<{id:string;oidc:string|null;admin:number}>('SELECT id,oidc,admin FROM accounts WHERE email=?',email)
    if(original){
        requireThat(!original.oidc&&!original.admin&&provider.linkExisting&&identity.verified===true,'This email uses another sign-in method',409)
        db.run('UPDATE accounts SET oidc=? WHERE id=? AND oidc IS NULL',[subject,original.id])
        return original.id
    }
    const first=!get('SELECT 1 FROM accounts LIMIT 1')
    requireThat(provider.allowNew&&(first||process.env.AUTODOCS_SIGNUP!=='closed'),'Contact the workspace administrator',403)
    const id=uuid()
    db.run('INSERT INTO accounts (id,email,name,oidc,admin) VALUES (?,?,?,?,?)',[id,email,identity.name.slice(0,80)||email,subject,+first])
    return id
}
