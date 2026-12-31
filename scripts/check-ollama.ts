import {test_site} from './harness'
import type {Session} from '../shared-types/records'
import type {Settings} from '../shared-types/models'
import {strict as assert} from 'node:assert'
const ctx=await test_site()
const {page,owner}=ctx
try {
    const model='qwen3:4b-instruct'
    const c=await (await owner.request.get('/api/settings')).json() as Settings
    for(const s of ['boundaries','annotate'] as const)Object.assign(c[s],{provider:'ollama',model,url:'http://127.0.0.1:11434',raw:false,threads:1,attempts:1,key:''})
    assert.ok((await owner.request.put('/api/settings',{data:c})).ok())
    const button=(name:string)=>page.getByRole('button',{name,exact:true})
    await page.goto('/')
    await button('Import').click()
    const cast=[{version:2,width:80,height:24},[.1,'o','$ cat site.conf\r\n'],[1,'o','listen 80;\r\n'],[2,'o','$ sed -i "s/80;/8080;/" site.conf\r\n'],[3,'o','$ cat site.conf\r\n'],[4,'o','listen 8080;\r\n']].map(x=>JSON.stringify(x)).join('\n')+'\n'
    await page.locator('.drop input').setInputFiles({name:'ports.cast',mimeType:'application/octet-stream',buffer:Buffer.from(cast)})
    await page.getByLabel('Display name').fill('Review the port')
    await button('Preview without saving').click()
    await page.locator('[role=dialog] pre').filter({hasText:'site.conf'}).waitFor()
    await button('Import without analysis').click()
    await button('Run selected models').click()
    await page.getByText('Analysis saved as a new timeline').waitFor({timeout:95000})
    const path='/api/sessions/'+new URL(page.url()).pathname.split('/').pop()
    const read=async():Promise<Session>=>await (await owner.request.get(path)).json()
    const s=await read()
    const note=s.notes.find(n=>n.model===model)
    assert.ok(note?.text)
    console.log(JSON.stringify({type:'result',notes:s.notes.length,model,text:note.text}))
    await page.locator('button.block.note').filter({hasText:note.text}).first().click()
    const field=page.getByLabel('Explanation',{exact:true})
    assert.equal(await field.inputValue(),note.text)
    await field.fill(note.text+' Verified on port 8080.')
    const patch=()=>page.waitForResponse(r=>r.request().method()==='PATCH'&&r.url().includes('/notes/'))
    const saving=patch()
    await button('Save').click()
    assert.ok((await saving).ok())
    const accepting=patch()
    await button('Accept').click()
    assert.ok((await accepting).ok())
    await page.reload()
    await page.locator('.xterm-screen').waitFor()
    const result=(await read()).notes.find(n=>n.id===note.id)
    assert.ok(result)
    assert.equal(result.status,'accepted')
    assert.equal(result.model,model)
    assert.ok(result.editor&&result.text.endsWith('Verified on port 8080.'))
    const download=await owner.request.get(path+'/cast?mode=annotated')
    assert.ok((await download.text()).includes('Verified on port 8080.'))
    assert.deepEqual(ctx.errors,[])
    console.log(JSON.stringify({type:'result',saved:true,approved:true,exported:true,editor:result.editor}))
} catch(e){console.error((await page.locator('body').innerText()).slice(-800),ctx.errors);throw e}
finally{await ctx.close()}
