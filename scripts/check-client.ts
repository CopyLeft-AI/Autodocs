// External
import {join,resolve,dirname} from 'node:path'
import {readdirSync,mkdirSync,openSync,closeSync} from 'node:fs'
import {strict as assert} from 'node:assert'
// Ours
import {root,server,base,first,signup,client,type Data} from '../src/test/workspace-fixture'
import type {Session} from '../shared-types/records'

const dir=join(root,'terminal')
mkdirSync(dir)
const binary=resolve(process.env.AUTODOCS_BIN||'runtime/autodocs')
const descriptor=process.platform==="linux"?openSync(root,"r"):undefined
const env={LANG:'C.UTF-8',PATH:dirname(binary)+':/usr/bin:/bin',AUTODOCS_CONFIG_DIR:join(root,'cli'),
    AUTODOCS_SERVER:base,TERM:'xterm-256color',SHELL:'/bin/sh',TMPDIR:descriptor===undefined?root:"/proc/"+process.pid+"/fd/"+descriptor}
/** Drain both channels while the server is listening on this thread. */
async function run(args:string[],input=''):Promise<string>{
    const proc=Bun.spawn([binary,...args],{env,cwd:dir,stdin:new Blob([input]),stdout:'pipe',stderr:'pipe'})
    const [code,out,err]=await Promise.all([proc.exited,new Response(proc.stdout).text(),new Response(proc.stderr).text()])
    if(code!==0)throw new Error(args[0]+' exited '+code+' '+err)
    return out
}
const close=await server()
try{
    await assert.rejects(run(['record','--account','--','/bin/sh','-c','touch unexpected']),/Sign in/)
    assert.deepEqual(readdirSync(dir),[],'Account mode must stop before recording when no account is present')
    const owner=client((await signup('terminal')).token)
    const device=await owner.send<{token:string}>('/devices',{label:'Integration fixture',days:1},201)
    await run(['connect','--token-stdin'],device.token+'\n')
    await run(['--json','record','--account','--title','Account only','--','/bin/echo','visible line'])
    assert.deepEqual(readdirSync(dir),[],'Account mode must not leave a cast or a recovery file')
    const list=JSON.parse(await run(['--json','list'])) as {sessions:Data[]}
    assert.equal(list.sessions.length,1)
    const saved=await owner.get<Session>('/sessions/'+list.sessions[0].id)
    assert.equal(saved.live,false)
    assert.ok(saved.recording.frames.some(frame=>frame[2].includes('visible line')))
    await Bun.write(join(dir,'site.conf'),'listen 80;\n')
    await run(['record','--watch-file','site.conf','--output','repair.cast','--','/bin/sh','-c',"printf 'listen 8080;\\n' > site.conf; cat site.conf"])
    const raw=await Bun.file(join(dir,'repair.cast')).text()
    assert.ok(raw.includes('Edit file '))
    const sample=JSON.parse(await run(['import','repair.cast','--json'])).session as Data
    const reviewed=await owner.get<Session>('/sessions/'+sample.id)
    assert.ok(reviewed.steps.some(step=>step.diff?.includes('+listen 8080;')))
    const formats=[
        [JSON.stringify({version:1,width:80,height:24,stdout:[[0.1,'v1\r\n']]})],
        [JSON.stringify({version:2,width:80,height:24}),JSON.stringify([.1,'o','v2\r\n'])],
        [JSON.stringify({version:3,term:{cols:80,rows:24,type:'xterm'}}),JSON.stringify([.1,'o','v3\r\n'])]
    ]
    for(const [idx,rows] of formats.entries()){
        const path='v'+(idx+1)+'.cast'
        await Bun.write(join(dir,path),rows.join('\n')+'\n')
        await run(['verify',path])
        const imported=JSON.parse(await run(['--json','import',path])).session as Data
        await run(['download',imported.id,'-o','saved-'+path])
        await run(['verify','saved-'+path])
        await run(['annotate',imported.id,'--start','0','--end','0.1','--kind','check','Validate this example'])
        const md=await run(['export',imported.id,'markdown'])
        assert.ok(md.includes('Validate this example'))
    }
    await owner.send('/sessions',{cast:first,title:'Synthetic Nginx fixture'},201)
    const hint=await run(['hint','sudo nginx -t'])
    assert.match(hint,/nginx|listen|8080/i)
    assert.match(await run(['ask','invalid parameter root']),/nginx|listen|8080/i)
    await run(['hints','mute-folder',dir])
    await run(['hints','snooze','30'])
    await run(['hints','wake'])
    const messages=[{id:1,method:'initialize'},{method:'notifications/initialized'},{id:2,method:'tools/list'}]
    const json=messages.map(m=>JSON.stringify({...m,jsonrpc:'2.0'})).join('\n')+'\n'
    const result=(await run(['mcp'],json)).trim().split('\n').map(s=>JSON.parse(s))
    assert.deepEqual(result.map(r=>r.id),[1,2])
    assert.ok(result[1].result.tools.some((t:{name:string})=>t.name==='how_did_i_fix'))
    const hooks=await run(['hook','bash','--auto-hints'])
    const lint=Bun.spawn(['/bin/bash','--noprofile','--norc','-n'],{env,cwd:dir,stdin:new Blob([hooks]),stderr:'pipe'})
    assert.equal(await lint.exited,0,await new Response(lint.stderr).text())
    const bashPath=join(dir,'exercise.sh')
    await Bun.write(bashPath,'#!/usr/bin/env bash\nset -euo pipefail\nDRY_RUN=1\necho exercise-ok\n')
    assert.equal(JSON.parse(await run(['--json','rehearse',bashPath,'--image','debian:stable-slim'])).executed,false)
    await assert.rejects(run(['rehearse',bashPath,'--image','debian:stable-slim','--execute']),/--expect/)
    await run(['logout'])
    console.log(JSON.stringify({type:'result',formats:formats.length,account:'no local file',patch:'detected',hint:'matched',mcp:result.length}))
}finally{close();if(descriptor!==undefined)closeSync(descriptor)}
