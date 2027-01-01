// External
import {SQL} from 'bun'
import type {Settings} from '../shared-types/models'
import {strict as assert} from 'node:assert'
import {mkdtempSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

/** Only create and remove a brand-new temporary database on an explicit local test server. */
const url=new URL(process.env.AUTODOCS_TEST_POSTGRES!)
assert.equal(url.hostname,'127.0.0.1')
assert.ok(url.pathname.endsWith('_test'))
const admin=new SQL(url.href)
const name='autodocs_test_'+crypto.randomUUID().replaceAll('-','')
await admin.unsafe('CREATE DATABASE '+name)
url.pathname='/'+name
const sql=new SQL(url.href)
const root=mkdtempSync(join(tmpdir(),'adpg-'))
const base='http://127.0.0.1:48285'
const app=resolve('src/api/server.ts')
const reader=crypto.randomUUID(),team=crypto.randomUUID(),older=crypto.randomUUID()
const env={PATH:process.env.PATH,TMPDIR:tmpdir(),PORT:'48285',HOST:'127.0.0.1',AUTODOCS_HOME:root,AUTODOCS_URL:base}
const owner=crypto.randomUUID(),session=crypto.randomUUID(),layer=crypto.randomUUID()
const email='author@example.test', password='test-'+crypto.randomUUID()
const cast='{"version":2,"width":80,"height":24,"duration":2}\n[0.2,"o","$ pwd\\r\\n"]\n[2,"o","/work\\r\\n"]\n'
/** Wait for this child's readiness event, never an unrelated listener on the port. */
async function launch(){
    const child=Bun.spawn([process.execPath,app],{cwd:root,env,stdout:'pipe',stderr:'inherit'})
    try{
        const output=child.stdout.getReader(), decoder=new TextDecoder()
        let line=''
        for(;;){
            const {done,value}=await output.read()
            if(done)break
            line+=decoder.decode(value,{stream:true})
            if(line.includes('"service":"AutoDocs"')){
                output.releaseLock()
                return child
            }
        }
        throw new Error('Server failed to start, exit '+await child.exited)
    }catch(error){child.kill();await child.exited;throw error}
}
async function request(path:string,token='',data?:unknown){
    const res=await fetch(base+'/api'+path,{method:data?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(data)})
    const result=await res.json() as {id:string;token:string;user:{id:string;admin:boolean};notes:{text:string}[];recording:{frames:[number,string,string][]};access:string;length:number}
    assert.ok(res.ok,JSON.stringify(result))
    return result
}
try{
    await Bun.write(join(root,'autodocs-app','.env.local'),'DATABASE_URL="'+url.href+'"\n')
    await sql`CREATE EXTENSION pgcrypto`
    await sql`CREATE TABLE users(id uuid PRIMARY KEY,email text,name text,password_hash text, role text, can_edit_settings boolean, rights_mode text)`
    const partial=Bun.spawn([process.execPath,app],{cwd:root,env,stdout:'pipe',stderr:'pipe'})
    try{
        const event=await partial.stdout.getReader().read()
        assert.ok(event.done,'Incomplete schema unexpectedly served an empty workspace')
        assert.notEqual(await partial.exited,0)
        assert.match(await new Response(partial.stderr).text(),/schema is incomplete/)
        assert.equal((await sql`SELECT initialized FROM autodocs_studio.workspace`)[0].initialized,false)
        assert.equal((await sql`SELECT count(*)::int AS n FROM autodocs_studio.records`)[0].n,0)
    }finally{if(partial.exitCode===null)partial.kill();await partial.exited}
    await sql`INSERT INTO users VALUES(${owner},${email},'Test author',crypt(${password},gen_salt('bf')),'admin',false,'own')`
    await sql`CREATE TABLE terminal_sessions(id uuid PRIMARY KEY,title text,duration_seconds integer,content text,recording text,created_at timestamptz)`
    await sql`INSERT INTO terminal_sessions VALUES(${session},'Original recording',2,'[]',${cast},now())`
    await sql`CREATE TABLE terminal_session_access(user_id uuid,terminal_session_id uuid,owner boolean,shared_at timestamptz,shared_by_user_id uuid,created_at timestamptz,can_annotate boolean)`
    await sql`INSERT INTO terminal_session_access VALUES(${owner},${session},true,null,null,now(),false)`
    await sql`CREATE TABLE annotation_layers(id uuid,terminal_session_id uuid,title text,position int,created_at timestamptz)`
    await sql`INSERT INTO annotation_layers VALUES(${layer},${session},'Earlier review',0,now())`
    await sql`CREATE TABLE annotations(id uuid,terminal_session_id uuid,layer_id uuid,start_ms int,end_ms int,text text,depth int,origin text,author_user_id uuid,author_name text,ai_backend text,ai_model text,boundary_backend text,boundary_model text,edited_by_user_id uuid,edited_by_name text,edited_at timestamptz,version int,created_at timestamptz)`
    await sql`INSERT INTO annotations VALUES(gen_random_uuid(),${session},${layer},0,1500,'Historical note',0,'human',${owner},'Test author',null,null,null,null,null,null,null,1,now())`
    await sql`INSERT INTO users VALUES(${reader},'reader@example.test','Reader',crypt(${password},gen_salt('bf')),'user',false,'own')`
    await sql`CREATE TABLE user_groups(id uuid,name text,is_admin boolean,can_edit_settings boolean)`
    await sql`INSERT INTO user_groups VALUES(${team},'Trusted',true,true)`
    await sql`CREATE TABLE user_group_members(group_id uuid,user_id uuid)`
    await sql`INSERT INTO user_group_members VALUES(${team},${reader})`
    await sql`INSERT INTO terminal_session_access VALUES(${reader},${session},false,now(),${owner},now(),true)`
    const labels=JSON.stringify({version:2,events:[{label:'No original saved',depth:-1,content:null}]})
    await sql`INSERT INTO terminal_sessions VALUES(${older},'Summary only',2,${labels},null,now())`
    await sql`INSERT INTO terminal_session_access VALUES(${owner},${older},true,null,null,now(),false)`
    const credential=crypto.randomUUID()
    for(const pass of [1,2]){
        const server=await launch()
        try{
            const {token,user}=await request('/login','',{email,password})
            assert.equal(user.id,owner)
            assert.equal(user.admin,true)
            const headers={authorization:'Bearer '+token,'content-type':'application/json'}
            const url=base+'/api/settings'
            const config=await (await fetch(url,{headers})).json() as Settings
            if(pass===1){
                config.annotate.provider='ssh'
                config.annotate.ssh={host:'inference.example',user:'fixture',auth:'password',port:22,secret:credential,engine:'ollama'}
                const saved=await fetch(url,{headers,method:'PUT',body:JSON.stringify(config)})
                assert.ok(saved.ok)
                assert.ok(!(await saved.text()).includes(credential))
            }else{
                assert.equal(config.annotate.ssh?.host,'inference.example')
                assert.equal(config.annotate.ssh?.hasSecret,true)
                assert.equal(config.annotate.ssh?.secret,undefined)
            }
            const rows=await sql`SELECT payload FROM autodocs_studio.records WHERE kind='ssh_connections'`
            assert.equal(rows.length,1)
            assert.ok(!JSON.stringify(rows).includes(credential))
            assert.ok(!JSON.stringify(rows).includes('inference.example'))
            assert.ok(!(await Bun.file(join(root,'config.json')).text()).includes(credential))
            const list=await request('/sessions',token)
            assert.equal(list.length,2)
            const shared=await request('/login','',{email:'reader@example.test',password})
            assert.equal(shared.user.admin,false)
            assert.equal((await request('/sessions',shared.token)).length,1)
            assert.equal((await request('/sessions/'+session,shared.token)).access,'editor')
            assert.equal((await request('/sessions/'+older,token)).notes[0].text,'No original saved')
            const original=await fetch(base+'/api/sessions/'+session+'/cast?mode=original',{headers:{authorization:'Bearer '+token}})
            assert.equal(await original.text(),cast)
            const data=await request('/sessions/'+session,token)
            assert.equal(data.notes.length,pass)
            assert.equal(data.notes[0].text,'Historical note')
            assert.equal(data.recording.frames[1][2],'/work\r\n')
            if(pass===1)await request('/sessions/'+session+'/notes',token,{text:'Added after upgrade',start:0,end:1})
            else assert.equal(data.notes[1].text,'Added after upgrade')
            assert.ok(!existsSync(join(root,'workspace.sqlite')))
            console.log(JSON.stringify({type:'result',pass,accounts:2,recordings:list.length,notes:data.notes.length}))
        }finally{server.kill();await server.exited}
    }
    assert.equal((await sql`SELECT count(*)::int AS n FROM public.annotations`)[0].n,1)
    assert.equal((await sql`SELECT recording FROM public.terminal_sessions WHERE id=${session}`)[0].recording,cast)
}finally{
    await sql.close()
    await admin.unsafe('DROP DATABASE '+name+' WITH (FORCE)')
    await admin.close()
}
