// External
import {once} from 'node:events'
import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {strict as assert} from 'node:assert'
// Ours
import {isolate} from './isolation'
import type {Person} from '../../shared-types/records'

export const root=mkdtempSync(join(tmpdir(),'autodocs-api-'))
export const base=isolate(root,48276)
export interface Login {token:string;user:Person}
export interface Data {id:string}
export const recording=[
    {version:2,width:96,height:24,timestamp:1700012345,title:'Synthetic site check'},
    [0.2,'o','demo$ pwd\r\n'],[1,'o','/work/site\r\n'],
    [2,'o','demo$ echo dawnmarker\r\n'],[3,'o','dawnmarker\r\n'],
    [4,'o','demo$ ./check\r\n'],[5,'o','\x1b[31mconfiguration error\x1b[0m\r\n'],
    [6,'o','demo$ ./repair\r\n'],[7,'o','updated\r\n'],
    [8,'o','demo$ ./check\r\n'],[9,'o','valid\r\n'],[10,'o','demo$ ']
].map(v=>JSON.stringify(v)).join('\n')+'\n'
export const first=await Bun.file('ui/public/examples/nginx-port.jsonl').text()
export const second=await Bun.file('ui/public/examples/nginx-port-rerun.jsonl').text()

/** Keep the application, fixtures, and all session grants inside this test process. */
export async function server(){
    const {application}=await import('../api/app')
    const {home}=await import('../store')
    assert.equal(home,root,'The integration cases require a fresh database')
    const app=application().listen(48276,'127.0.0.1')
    await once(app,'listening')
    return ()=>{app.closeAllConnections();app.close()}
}
/** Capture HTTP failures at their original call site. */
export async function request(token:string,path:string,method='GET',body?:unknown,status=200):Promise<Response>{
    const raw=body instanceof Blob
    const response=await fetch(base+'/api'+path,{method,headers:{
        ...(token?{authorization:'Bearer '+token}:{}),
        ...(!raw?{'content-type':'application/json'}:{})},
        body:body===undefined?undefined:raw?body:JSON.stringify(body)})
    if(response.status!==status)throw new Error(method+' '+path+' expected '+status+' got '+response.status+' '+(await response.text()).slice(0,500))
    return response
}
/** Bind every call to the current account. A guest has an empty token. */
export function client(token=''){
    return {
        response:(path:string,method='GET',body?:unknown,status=200)=>request(token,path,method,body,status),
        get:async<T>(path:string):Promise<T>=>(await request(token,path)).json() as Promise<T>,
        send:async<T>(path:string,body:unknown,status=200,method='POST'):Promise<T>=>
            (await request(token,path,method,body,status)).json() as Promise<T>
    }
}
/** Synthetic test users are recreated in a unique temporary store on every invocation. */
export function signup(name:string):Promise<Login>{
    return client().send('/signup',{email:name+'@example.test',name,password:'test-'+crypto.randomUUID()},201)
}
