// External
import type {Database} from 'bun:sqlite'
// Ours
import type {PendingWrite} from './writer'
import {catalog_document,catalog_session} from '../knowledge/catalog'
import type {DocumentVersion} from '../../shared-types/search'

interface Change {kind:string;position:number}
export interface Stored extends Change {payload:Record<string,string|number|null|{bytes:string}>}

/** Search indexes are derived. Persist every ordinary application table, including future ones. */
export function relations(db:Database):Set<string>{
    return new Set(db.query<{name:string},[]>("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%' AND name!='catalog'").all().map(row=>identifier(row.name)))
}
function identifier(name:string):string{
    if(!/^[A-Za-z_][A-Za-z_0-9]*$/.test(name))throw new Error('Invalid stored field')
    return name
}

/** Restore original row order, including integer identities, before rebuilding private search. */
export function load_rows(db:Database,tables:Set<string>,rows:Stored[]):void{
    for(const {kind,position,payload} of rows){
        if(!tables.has(kind))throw new Error('Unknown PostgreSQL workspace table')
        const fields=Object.keys(payload).map(k=>'"'+identifier(k)+'"')
        const values=Object.values(payload).map(v=>v&&typeof v==='object'?Buffer.from(v.bytes,'base64'):v)
        db.run('INSERT INTO "'+kind+'" (rowid,'+fields.join(',')+') VALUES (?'+',?'.repeat(fields.length)+')',[position,...values])
    }
}
export function rebuild_search(db:Database):void{
    if(db.query('PRAGMA foreign_key_check').get())throw new Error('Broken workspace references')
    for(const row of db.query<{data:string},[]>('SELECT data FROM sessions').all())catalog_session(db,JSON.parse(row.data))
    for(const doc of db.query<DocumentVersion,[]>(`SELECT d.*,coalesce(c.revision,1) revision FROM documents d LEFT JOIN changes c ON c.id=d.id
        WHERE NOT EXISTS(SELECT 1 FROM documents newer WHERE newer.owner=d.owner AND newer.path=d.path AND newer.rowid>d.rowid)`).all())catalog_document(db,doc)
}

/** The change set lives inside the SQLite transaction, so savepoint rollbacks discard their own changes. */
export function track(db:Database,tables:Set<string>):void{
    db.exec('PRAGMA recursive_triggers=ON; CREATE TEMP TABLE pending_writes(kind TEXT,position INTEGER,PRIMARY KEY(kind,position))')
    for(const table of tables){
        for(const action of ['INSERT','UPDATE','DELETE']){
            const row=action==='DELETE'?'old':'new'
            db.exec(`CREATE TEMP TRIGGER "track_${action}_${table}" AFTER ${action} ON "${table}"
                BEGIN INSERT INTO pending_writes VALUES('${table}',${row}.rowid) ON CONFLICT DO NOTHING; END`)
        }
    }
}

/** Only changed rows cross the worker boundary. Batches share one PostgreSQL transaction. */
function batches(db:Database):string[]{
    const chunks:string[]=[]
    let batch:string[]=[],size=0
    for(const {kind,position} of db.query<Change,[]>('SELECT kind,position FROM pending_writes').all()){
        const row=db.query<Record<string,unknown>,[number]>('SELECT * FROM "'+identifier(kind)+'" WHERE rowid=?').get(position)
        const payload=row&&Object.fromEntries(Object.entries(row).map(([k,v])=>[k,v instanceof Uint8Array?{bytes:Buffer.from(v).toString('base64')}:v]))
        const text=JSON.stringify({kind,position,payload})
        batch.push(text)
        size+=text.length
        if(size>=2_000_000){chunks.push('['+batch.join(',')+']');batch=[];size=0}
    }
    if(batch.length)chunks.push('['+batch.join(',')+']')
    db.run('DELETE FROM pending_writes')
    return chunks
}

/** Preserve synchronous repository contracts. Never serve a stale projection after an uncertain commit. */
export function attach_writer(db:Database,url:string,epoch:string,initialize:boolean):void{
    const writer=new Worker(new URL('./writer.ts',import.meta.url).href)
    const transaction=db.transaction.bind(db)
    const run=db.run.bind(db)
    function flush(first=false):void{
        const changes=batches(db)
        if(!first&&!changes.length)return
        const signal=new SharedArrayBuffer(4)
        const status=new Int32Array(signal)
        writer.postMessage({epoch,changes,signal,url} satisfies PendingWrite)
        Atomics.wait(status,0,0,120000)
        if(Atomics.load(status,0)!==1){
            process.stderr.write('PostgreSQL write was not confirmed. Restart AutoDocs to reload committed data.\n')
            process.exit(1)
        }
    }
    if(initialize)flush(true)
    db.transaction=((fn:(...args:unknown[])=>unknown)=>db.inTransaction?transaction(fn):transaction((...args:unknown[])=>{
        const result=fn(...args)
        flush()
        return result
    })) as typeof db.transaction
    const single=transaction((...args:Parameters<typeof run>)=>{
        const result=run(...args)
        flush()
        return result
    })
    db.run=((...args:Parameters<typeof run>)=>db.inTransaction?run(...args):single(...args)) as typeof db.run
}
