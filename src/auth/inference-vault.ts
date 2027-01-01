import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import type {Model,SshConfig,Settings} from '../../shared-types/models'
import {db,get,home} from '../store'
import {Problem,requireThat,uuid} from '../domain/errors'

db.exec('CREATE TABLE IF NOT EXISTS ssh_connections(id TEXT PRIMARY KEY, encrypted TEXT NOT NULL)')
export const ssh_schema=z.object({
    host:z.string().trim().max(253),port:z.number().int().min(1).max(65535),user:z.string().trim().max(64),
    auth:z.enum(['agent','key','password']),secret:z.string().max(65536).optional(),
    engine:z.enum(['ollama','llamacpp']),gguf:z.string().trim().max(4096).optional()
})

function material(create=false):Buffer{
    const path=join(home,'ssh-vault.key')
    const env=process.env.AUTODOCS_SSH_VAULT_KEY
    if(!env&&!existsSync(path)&&create)writeFileSync(path,randomBytes(32),{flag:'wx',mode:0o600})
    const key=env?Buffer.from(env,'base64'):existsSync(path)?readFileSync(path):undefined
    requireThat(key?.length===32,'Provide the original 32-byte SSH vault key',409)
    return key
}

export function connection(m:Model):SshConfig{
    requireThat(m.provider==='ssh','Select SSH first')
    const row=get<{encrypted:string}>('SELECT encrypted FROM ssh_connections WHERE id=?',m.url)
    requireThat(row,'Save an SSH connection first',409)
    const data=Buffer.from(row.encrypted,'base64')
    const key=material()
    try{
        const decipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12))
        decipher.setAAD(Buffer.from(m.url))
        decipher.setAuthTag(data.subarray(12,28))
        return ssh_schema.parse(JSON.parse(Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString()))
    }catch{throw new Problem(409,'Could not unlock this SSH connection. Check the workspace vault key.')}
}

export function models(c:Settings):Model[]{
    return [c.boundaries,c.annotate,...(c.profiles??[]).map(p=>p.model)]
}

export function hydrate(c:Settings):Settings{
    for(const m of models(c)){
        if(m.provider!=='ssh'){delete m.ssh;continue}
        const {secret,...fields}=connection(m)
        m.ssh={...fields,hasSecret:!!secret}
    }
    return c
}

/** Only the previous slot can supply a stored secret. Ignore browser-supplied references. */
export function save_connection(m:Model,old?:Model):void{
    requireThat(m.ssh,'Missing SSH settings')
    const next=ssh_schema.parse(m.ssh)
    const prior=old?.provider==='ssh'?connection(old):undefined
    if(next.auth==='agent')delete next.secret
    else if(!next.secret&&prior&&prior.host===next.host&&prior.port===next.port&&prior.user===next.user&&prior.auth===next.auth)next.secret=prior.secret
    if(!next.secret)delete next.secret
    delete m.key
    delete m.ssh
    m.local=false
    if(prior&&old&&JSON.stringify(ssh_schema.parse(next))===JSON.stringify(prior)){
        m.url=old.url
        return
    }
    m.url='ssh://workspace/'+uuid()
    const iv=randomBytes(12)
    const cipher=createCipheriv('aes-256-gcm',material(true),iv)
    cipher.setAAD(Buffer.from(m.url))
    const payload=Buffer.concat([cipher.update(JSON.stringify(next)),cipher.final()])
    db.run('INSERT INTO ssh_connections VALUES (?,?)',[m.url,Buffer.concat([iv,cipher.getAuthTag(),payload]).toString('base64')])
}

export function prune_connections(current:Settings,previous:Settings):void{
    const keep=[...models(current),...models(previous)].filter(m=>m.provider==='ssh').map(m=>m.url)
    db.run('DELETE FROM ssh_connections WHERE id NOT IN (SELECT value FROM json_each(?))',[JSON.stringify(keep)])
}
