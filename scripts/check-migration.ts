// External
import {join} from 'node:path'
import {strict as assert} from 'node:assert'
// Ours
import {root,recording,server,signup,client,type Data} from '../src/test/workspace-fixture'
import type {Session} from '../shared-types/records'

interface Outcome {
    message?:string;digest:string;type:string;retentionBlocked:boolean;links:{current:string}[]
    run:string;inserted:string[];unchanged:string[];removed:string[]
    snapshot:{terminal_sessions:Data[]}
}
/** Exercise the operator command in a second process against only this disposable workspace. */
async function migrate(args:string[],expected=0):Promise<Outcome>{
    const proc=Bun.spawn([process.execPath,'scripts/migrate.ts',...args,'--home',root],{
        env:{...process.env,AUTODOCS_STRICT:'1'},stderr:'pipe',stdout:'pipe'
    })
    const [exit,output,errors]=await Promise.all([proc.exited,new Response(proc.stdout).text(),new Response(proc.stderr).text()])
    const result=JSON.parse(output.trim().split('\n').at(-1)!) as Outcome
    assert.equal(exit,expected,result.message??errors)
    if(expected!==0)assert.equal(result.type,'error')
    else assert.ok(['artifact','result'].includes(result.type))
    return result
}
const close=await server()
try {
    const operator=await signup('migration')
    const user=client(operator.token)
    const snapshot=join(root,'historical.json'),map=join(root,'mapping.json')
    const oldOwner=crypto.randomUUID(),oldSession=crypto.randomUUID()
    await Bun.write(snapshot,JSON.stringify({
        users:[{id:oldOwner,name:'Synthetic historical user'}],
        terminal_sessions:[{id:oldSession,title:'Historical check',duration_seconds:10,recording,
            created_at:'2025-11-21T11:00:00.000Z'}],
        terminal_session_access:[{user_id:oldOwner,terminal_session_id:oldSession,owner:true}]
    }))
    await Bun.write(map,JSON.stringify({[oldOwner]:operator.user.id}))
    const input=['--source','migration-test','--map',map,'--snapshot',snapshot]
    const pending=await migrate(['plan',...input,'--retain-originals'])
    assert.ok(pending.retentionBlocked)
    const denied=await migrate(['apply',...input,'--retain-originals','--digest',pending.digest],1)
    assert.match(denied.message??'',/forbids retaining/)
    const preview=await migrate(['plan',...input])
    assert.equal(preview.links.length,1)
    await migrate(['apply',...input,'--digest',pending.digest],1)
    assert.deepEqual(await user.get('/sessions'),[])
    const apply=['apply',...input,'--digest',preview.digest]
    const result=await migrate(apply)
    assert.equal(result.inserted.length,1)
    const current=preview.links[0].current
    const saved=await user.get<Session>('/sessions/'+current)
    assert.equal(saved.title,'Historical check')
    assert.ok(!saved.kept)
    const repeat=await migrate(apply)
    assert.equal(repeat.unchanged.length,1)
    const reverse=await migrate(['reverse','--run',result.run,'--owner',operator.user.id,'--session',oldSession])
    assert.equal(reverse.snapshot.terminal_sessions[0].id,oldSession)
    const undone=await migrate(['undo','--run',result.run,'--digest',result.digest])
    assert.deepEqual(undone.removed,[oldSession])
    assert.deepEqual(await user.get('/sessions'),[])
    console.log(JSON.stringify({type:'result',strictRetention:'blocked',inserted:1,repeated:1,reversed:1,undone:1}))
}finally{close()}
