import {SQL} from 'bun'
import type {Database} from 'bun:sqlite'
import {relations,load_rows,rebuild_search,track,attach_writer,type Stored} from './projection'
import {migration_journal_schema} from '../migration/workspace'
import {import_legacy} from '../migration/automatic'

/** One scheduler per database. A new owner invalidates the old writer after a network partition. */
export async function connect_postgres(db:Database,url:string):Promise<void>{
    const pool=new SQL({url,max:1,connectionTimeout:12,idleTimeout:0,maxLifetime:0})
    const sql=await pool.reserve()
    const epoch=crypto.randomUUID()
    try{
        const [owner]=await sql`SELECT pg_try_advisory_lock(174524,21939) AS claimed,pg_backend_pid() AS pid`
        if(!owner.claimed)throw new Error('Another AutoDocs server is using this PostgreSQL workspace')
        await sql`CREATE SCHEMA IF NOT EXISTS autodocs_studio`
        await sql`CREATE TABLE IF NOT EXISTS autodocs_studio.workspace(
            id int PRIMARY KEY CHECK(id=1),epoch uuid NOT NULL, initialized boolean NOT NULL DEFAULT false,version int NOT NULL DEFAULT 1)`
        await sql`CREATE TABLE IF NOT EXISTS autodocs_studio.records(
            kind text NOT NULL,position bigint NOT NULL,payload jsonb NOT NULL,PRIMARY KEY(kind,position))`
        const [state]=await sql`INSERT INTO autodocs_studio.workspace(id,epoch) VALUES(1,${epoch})
            ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch RETURNING initialized,version`
        if(state.version!==1)throw new Error('Unsupported PostgreSQL workspace version')
        db.exec(migration_journal_schema)
        const tables=relations(db)
        if(state.initialized){
            db.exec('PRAGMA foreign_keys=OFF')
            let kind='',position=0
            for(;;){
                const rows=await sql`SELECT kind,position::float8 AS position,payload FROM autodocs_studio.records
                    WHERE (kind,position)>(${kind},${position}::bigint) ORDER BY kind,position LIMIT 100` as Stored[]
                if(!rows.length)break
                load_rows(db,tables,rows)
                ;({kind,position}=rows[rows.length-1])
            }
            db.exec('PRAGMA foreign_keys=ON')
            rebuild_search(db)
        }
        track(db,tables)
        if(!state.initialized)await import_legacy(db,url)
        attach_writer(db,url,epoch,!state.initialized)
        setInterval(async()=>{
            try{
                const [row]=await sql`SELECT epoch,pg_backend_pid() AS pid FROM autodocs_studio.workspace WHERE id=1`
                if(row.pid===owner.pid&&row.epoch===epoch)return
            }catch{/* Stop if exclusivity can no longer be established. */}
            process.exit(1)
        },15000).unref()
    }catch(error){
        sql.release()
        await pool.close()
        throw error
    }
}
