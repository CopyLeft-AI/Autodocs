import { strict as assert } from 'node:assert'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { launch_browser } from './browser'
import { isolate } from '../src/test/isolation'
import { visit } from './invitation'

/** One recording crossing account, guest, playback, export and ingestion boundaries. */
const base=isolate(mkdtempSync(join(tmpdir(),'autodocs-live-')),48270)
const {application}=await import('../src/api/app')
const {createServer}=await import('vite')
const app=application()
const vite=await createServer({server:{middlewareMode:true,hmr:{host:'127.0.0.1',port:48271},watch:null},appType:'spa'})
app.use(vite.middlewares)
const server=app.listen(48270,'127.0.0.1')
await once(server,'listening')
const browser=await launch_browser()
const errors:string[]=[]
const pending=new Set<string>()
/** Report stalled module requests separately from page exceptions. */
function observe(page:import('playwright-core').Page):void{
    page.on('pageerror',e=>errors.push(e.message))
    page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
    page.on('request',r=>pending.add(r.url()))
    page.on('requestfinished',r=>pending.delete(r.url()))
    page.on('requestfailed',r=>{if(r.failure()?.errorText!=='net::ERR_ABORTED')errors.push(r.url())})
}
try{
    const owner=await browser.newContext(),guest=await browser.newPage()
    guest.setDefaultTimeout(300000)
    owner.setDefaultTimeout(300000)
    observe(guest)
    const post=async(path:string,data:unknown)=>{
        const res=await owner.request.post(base+'/api'+path,{data})
        assert.ok(res.ok(),await res.text())
        return res.json()
    }
    const account={email:'owner@example.test',password:crypto.randomUUID()}
    await post('/signup',{...account,name:'Recorder'})
    const invite=await visit({base,root:process.env.AUTODOCS_HOME!,page:guest,account})
    const page=await owner.newPage()
    observe(page)
    await page.goto(base+'/sessions/'+invite.id,{waitUntil:'domcontentloaded'})
    await page.getByLabel('Playhead time').waitFor()
    await page.locator('.xterm-screen').waitFor()
    const cast=await (await owner.request.get(base+'/api/sessions/'+invite.id+'/cast')).text()
    assert.ok(cast.includes('site.conf')&&cast.includes('Working directory confirmed.'))
    const messages=await owner.request.get(base+'/api/live/'+invite.id+'/messages')
    assert.deepEqual((await messages.json() as {text:string}[]).map(row=>row.text),['Which file sets the port?','Mark: Inspect site.conf'])
    const copy=await post('/sessions',{title:'Imported',cast})
    assert.ok(copy.id)
    assert.notEqual(copy.id,invite.id)
    await page.goto(base+'/sessions/'+copy.id,{waitUntil:'domcontentloaded'})
    await page.getByLabel('Playhead time').waitFor()
    assert.deepEqual(errors.filter(e=>!e.includes('401')),[])
    console.log(JSON.stringify({type:'result',flow:'record-share-download-import',bytes:cast.length}))
}catch(error){
    console.error(JSON.stringify({type:'error',errors:errors.slice(0,6),pending:[...pending].slice(0,10)}))
    for(const context of browser.contexts())for(const page of context.pages()){
        if(!page.isClosed())console.error(JSON.stringify({type:'error',title:await page.title(),text:(await page.locator('body').innerText({timeout:1500}).catch(()=>'' )).slice(0,800)}))
    }
    throw error
}finally{
    for(const context of browser.contexts())for(const page of context.pages()){await page.close();assert.ok(page.isClosed())}
    await browser.close();await vite.close();server.closeAllConnections();server.close()
}
