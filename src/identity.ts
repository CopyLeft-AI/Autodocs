import {Client, Filter} from 'ldapts'
import {all,db} from './store'
import {requireThat} from './domain/errors'

/** Only directory-verified identities can acquire rights by email. */
export async function syncGroups(user?:string):Promise<number>{
    const url=process.env.LDAP_URL, base=process.env.LDAP_BASE
    requireThat(url?.startsWith('ldaps://')&&base,'Set LDAP_URL to an LDAPS address and configure LDAP_BASE')
    const client=new Client({url:url!,timeout:8000,connectTimeout:5000})
    try{
        if(process.env.LDAP_BIND_DN)await client.bind(process.env.LDAP_BIND_DN,process.env.LDAP_BIND_PASSWORD??'')
        const teams=all<{name:string;remote:string}>("SELECT name,remote FROM teams WHERE remote<>''")
        const users=all<{id:string;email:string}>('SELECT id,email FROM accounts WHERE oidc IS NOT NULL AND (? IS NULL OR id=?)',user??'',user??'')
        const candidates=user?users:all<{id:string;email:string}>('SELECT id,email FROM accounts WHERE oidc IS NOT NULL')
        const changes:{id:string;dirs:string[]}[]=[]
        for(const candidate of candidates){
            const result=await client.search(base,{scope:'sub',filter:'(mail='+Filter.escape(candidate.email)+')',attributes:['memberOf'],sizeLimit:2})
            requireThat(result.searchEntries.length<=1,'Ambiguous directory identity',409)
            const values=result.searchEntries[0]?.memberOf??[]
            const dirs=(Array.isArray(values)?values:[values]).map(String)
            changes.push({id:candidate.id,dirs})
        }
        db.transaction(()=>{
            for(const {id,dirs} of changes)for(const team of teams){
                db.run('DELETE FROM members WHERE person=? AND team=?',[id,team.name])
                if(dirs.includes(team.remote))db.run('INSERT INTO members VALUES (?,?)',[team.name,id])
            }
        })()
        return changes.length
    }finally{await client.unbind()}
}
