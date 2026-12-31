// External
import {mkdtempSync,mkdirSync,existsSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import {strict as assert} from 'node:assert'
import type {Page,Browser,BrowserContext} from 'playwright-core'
// Ours
import {isolate} from '../src/test/isolation'
import {launch_browser} from './browser'

export interface TestSite{
    browser:Browser;owner:BrowserContext;page:Page;base:string;root:string;output:string
    errors:string[];token:string;close:()=>Promise<void>
}
/** Capture console and network failures, including failed module and asset requests. */
export function observe(page:Page,errors:string[]):void{
    page.on('pageerror',e=>errors.push(e.message))
    page.on('console',m=>{if(m.type()==='error'&&!m.text().includes('401'))errors.push(m.text())})
    page.on('response',r=>{if(r.status()>=400&&!(r.status()===401&&r.url().endsWith('/api/me')))errors.push(r.status()+' '+r.url())})
    page.on('requestfailed',r=>{if(r.failure()?.errorText!=='net::ERR_ABORTED')errors.push(r.url())})
}
/** Only the test instance uses this temporary database and these listener ports. */
export async function test_site():Promise<TestSite>{
    const root=mkdtempSync(join(tmpdir(),'autodocs-demo-'))
    const output=resolve(process.env.AUTODOCS_OUTPUT||join(root,'artifacts'))
    mkdirSync(output,{recursive:true})
    if(!existsSync(join(process.env.WEB_DIST||'dist','index.html')))throw new Error('Build the web client before starting the browser checks')
    const port=Number(process.env.AUTODOCS_TEST_PORT||48270),base=isolate(root,port)
    const {site}=await import('../src/api/site')
    const {bootJobs}=await import('../src/analysis/jobs')
    const server=site().listen(port,'127.0.0.1')
    await once(server,'listening')
    bootJobs()
    const browser=await launch_browser().catch(error=>{server.close();throw error})
    try{
        const owner=await browser.newContext({baseURL:base,viewport:{width:1376,height:900},colorScheme:'dark'})
        const signup=await owner.request.post('/api/signup',{data:{name:'Operator',email:'operator@example.test',password:crypto.randomUUID()}})
        assert.equal(signup.status(),201)
        const {token}=await signup.json()
        const errors:string[]=[]
        const page=await owner.newPage()
        observe(page,errors)
        return {browser,owner,page,base,token,root,output,errors,close:async()=>{
            for(const context of browser.contexts())for(const tab of context.pages()){
                await tab.close()
                assert.ok(tab.isClosed())
            }
            await browser.close()
            server.closeAllConnections()
            server.close()
        }}
    }catch(error){await browser.close();server.close();throw error}
}
/** API setup for flows whose subject is the editor or CLI. */
export async function example(ctx:TestSite,clean=false):Promise<string>{
    const name=clean?'nginx-port-rerun':'nginx-port'
    const cast=await Bun.file('ui/public/examples/'+name+'.jsonl').text()
    const res=await ctx.owner.request.post('/api/sessions',{data:{cast,title:clean?'Clean repeat on port 8080':'Serve the site on port 8080',
        source:'Synthetic Fall 2026 example',project:'Examples',license:'CC0-1.0',consent:'synthetic'}})
    assert.ok(res.ok(),await res.text())
    return (await res.json()).id
}
