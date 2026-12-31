// External
import {SQL} from 'bun'

export interface PendingWrite {epoch:string; changes:string[]; signal:SharedArrayBuffer; url:string}
let pool:SQL|undefined

/** Commit one workspace transaction before acknowledging its caller. */
async function persist(input:PendingWrite):Promise<void>{
    const signal=new Int32Array(input.signal)
    let status=-1
    try{
        pool??=new SQL({url:input.url,max:1,connectionTimeout:10})
        await pool.begin(async sql=>{
            const locked=await sql`SELECT 1 FROM autodocs_studio.workspace WHERE id=1 AND epoch=${input.epoch} FOR UPDATE`
            if(!locked.length)throw new Error('Writer superseded')
            for(const batch of input.changes){
                await sql`WITH delta AS (
                    SELECT * FROM jsonb_to_recordset(${batch}::text::jsonb) AS d(kind text, position bigint, payload jsonb)
                ), removed AS (
                    DELETE FROM autodocs_studio.records r USING delta d
                    WHERE d.payload IS NULL AND r.kind=d.kind AND r.position=d.position
                )
                INSERT INTO autodocs_studio.records(kind,position,payload)
                SELECT kind,position,payload FROM delta WHERE payload IS NOT NULL
                ON CONFLICT(kind,position) DO UPDATE SET payload=excluded.payload`
            }
            await sql`UPDATE autodocs_studio.workspace SET initialized=true WHERE id=1`
        })
        status=1
    }finally{
        Atomics.store(signal,0,status)
        Atomics.notify(signal,0)
    }
}
const scope=globalThis as unknown as {onmessage:(e:MessageEvent<PendingWrite>)=>void}
scope.onmessage=e=>{void persist(e.data).catch(()=>undefined)}
