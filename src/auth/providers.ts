// External
import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto'
import {z} from 'zod'
// Ours
import {db,all,get,digest} from '../store'
import {requireThat,now} from '../domain/errors'
import {choices,type IdentityPolicy,type DirectorySettings} from '../../shared-types/providers'
import {origin} from '../settings'

db.exec('CREATE TABLE IF NOT EXISTS providers(id TEXT PRIMARY KEY, policy TEXT NOT NULL, encrypted TEXT NOT NULL)')
const schema=z.object({
    id:z.string().regex(/^[a-z0-9-]{1,60}$/),name:z.string().trim().min(1).max(100),
    issuer:z.string().url().startsWith('https://'),clientId:z.string().trim().min(1).max(2048),
    allowNew:z.boolean().default(true),linkExisting:z.boolean().default(false),trustEmail:z.boolean().default(false),
    domains:z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+$/)).max(100).default([]),
    enabled:z.boolean().default(true),secret:z.string().min(1).max(8192).optional()
})
interface RecordRow {policy:string;encrypted:string}
const managed=z.array(schema).parse(process.env.AUTODOCS_OIDC?JSON.parse(process.env.AUTODOCS_OIDC):
    process.env.GOOGLE_CLIENT_ID?[{id:'google',name:'Google',issuer:'https://accounts.google.com',clientId:process.env.GOOGLE_CLIENT_ID,secret:process.env.GOOGLE_CLIENT_SECRET}]:[])
const material=()=>Buffer.from(process.env.SSO_SECRET_KEY??'','base64')
const associated=(p:IdentityPolicy)=>Buffer.from(JSON.stringify([p.id,p.issuer,p.clientId]))
/** Bind each encrypted credential to the identity provider and client that own it. */
function seal(policy:IdentityPolicy,secret:string):string{
    const iv=randomBytes(12)
    const cipher=createCipheriv('aes-256-gcm',material(),iv)
    cipher.setAAD(associated(policy))
    const result=Buffer.concat([cipher.update(secret,'utf8'),cipher.final()])
    return Buffer.concat([iv,cipher.getAuthTag(),result]).toString('base64')
}
function unseal(policy:IdentityPolicy,encrypted:string):string{
    const data=Buffer.from(encrypted,'base64')
    const cipher=createDecipheriv('aes-256-gcm',material(),data.subarray(0,12))
    cipher.setAAD(associated(policy))
    cipher.setAuthTag(data.subarray(12,28))
    return Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8')
}
/** Only the server-side callback can open stored credentials. */
export function provider(id:string):IdentityPolicy&{secret:string;version:string}{
    const local=managed.find(p=>p.id===id)
    const row=local?undefined:get<RecordRow>('SELECT policy,encrypted FROM providers WHERE id=?',id)
    const p:IdentityPolicy|undefined=local??(row?JSON.parse(row.policy):undefined)
    requireThat(p?.enabled,'Identity provider unavailable',404)
    const secret=local?.secret??(row?unseal(p,row.encrypted):'')
    requireThat(secret,'Configure a client secret first',409)
    return {...p,secret,version:digest(JSON.stringify([p,secret]))}
}
/** Secrets are write-only. Environment-managed rows take precedence and cannot be changed in the UI. */
export function provider_settings():DirectorySettings{
    const providers:IdentityPolicy[]=managed.map(p=>{const {secret,...safe}=p;return {...safe,managed:true,hasSecret:Boolean(secret)}})
    for(const row of all<RecordRow>('SELECT policy,encrypted FROM providers ORDER BY id')){
        const policy:IdentityPolicy=JSON.parse(row.policy)
        if(!providers.some(p=>p.id===policy.id))providers.push({...policy,hasSecret:!!row.encrypted})
    }
    return {providers,origin,canWrite:material().length===32}
}
/** Preserve an old key only when the endpoint, client and provider identifier all match. */
export function update_provider(input:unknown,editor:string):DirectorySettings{
    const {secret,...policy}=schema.parse(input)
    requireThat(!managed.some(p=>p.id===policy.id),'Edit this provider through the server environment',409)
    requireThat(material().length===32,'Set SSO_SECRET_KEY to 32 base64-encoded random bytes on the server',409)
    const url=new URL(policy.issuer)
    requireThat(!url.username&&!url.password&&!url.search&&!url.hash,'Use a plain HTTPS issuer URL')
    if(['github','discord'].includes(policy.id))requireThat(policy.issuer===choices.find(p=>p.id===policy.id)?.issuer,'Use the fixed identity service address')
    const prior=get<RecordRow>('SELECT * FROM providers WHERE id=?',policy.id)
    const match=prior&&associated(JSON.parse(prior.policy)).equals(associated(policy))
    const encrypted=secret?seal(policy,secret):match?prior!.encrypted:''
    requireThat(encrypted,'Enter a client secret for the selected issuer and client')
    db.run('INSERT OR REPLACE INTO providers VALUES (?,?,?)',[policy.id,JSON.stringify({...policy,changed:now(),editor}),encrypted])
    return provider_settings()
}
