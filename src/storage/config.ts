// External
import {existsSync,readFileSync} from 'node:fs'
import {parseEnv} from 'node:util'

/** Accept explicit configuration only. A listening PostgreSQL port does not identify a workspace. */
export function database_url(env:NodeJS.ProcessEnv=process.env,root='autodocs-app'):string|undefined {
    if(env.AUTODOCS_BACKEND==='sqlite')return
    if(env.AUTODOCS_BACKEND&&!['auto','postgres'].includes(env.AUTODOCS_BACKEND))throw new Error('Invalid AUTODOCS_BACKEND')
    const vars:Record<string,string|undefined>={...env}
    if(!vars.AUTODOCS_DATABASE_URL&&!vars.DATABASE_URL&&!vars.PGDATABASE&&!vars.POSTGRES_DB){
        for(const name of ['.env.local','.env']){
            const path=root+'/'+name
            if(!existsSync(path))continue
            for(const [key,value] of Object.entries(parseEnv(readFileSync(path,'utf8'))))vars[key]||=value
        }
    }
    let raw=vars.AUTODOCS_DATABASE_URL||vars.DATABASE_URL
    const db=vars.PGDATABASE||vars.POSTGRES_DB
    if(!raw&&db){
        const user=vars.PGUSER||vars.POSTGRES_USER
        if(!user)throw new Error('PostgreSQL requires a configured database user')
        const uri=new URL('postgresql://127.0.0.1')
        const host=vars.PGHOST||'127.0.0.1', port=vars.PGPORT||'5432'
        if(!/^\d+$/.test(port)||Number(port)<1||Number(port)>65535||!/^([\w.-]+|\[[\da-f:]+\])$/i.test(host))throw new Error('Invalid PGHOST or PGPORT')
        uri.host=host+':'+port
        if(!uri.port)throw new Error('Invalid PostgreSQL host')
        uri.username=user
        uri.password=vars.PGPASSWORD||vars.POSTGRES_PASSWORD||''
        uri.pathname='/'+encodeURIComponent(db)
        raw=uri.href
    }
    if(!raw&&env.AUTODOCS_BACKEND!=='postgres')return
    if(!raw||!/^postgres(?:ql)?:\/\//i.test(raw))throw new Error('Set AUTODOCS_DATABASE_URL to the PostgreSQL database or select AUTODOCS_BACKEND=sqlite')
    try{
        const uri=new URL(raw)
        if(!uri.hostname||uri.pathname.length<2||raw.includes('${'))throw new Error()
    }catch{throw new Error('Invalid PostgreSQL connection settings')}
    return raw
}
