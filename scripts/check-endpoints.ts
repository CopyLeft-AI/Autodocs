import {strict as assert} from 'node:assert'
import {join} from 'node:path'
import {test_site} from './harness'
import type {Settings} from '../shared-types/models'

const ctx=await test_site()
const {page,owner}=ctx
const calls:string[]=[]
const fixture=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
    calls.push(req.url)
    return Response.json({message:{content:'NEW'},done:true})
}})
try{
    const button=(name:string)=>page.getByRole('button',{name,exact:true})
    const read=async()=>await (await owner.request.get('/api/settings')).json() as Settings
    const saved=async(action:()=>Promise<unknown>)=>{
        const pending=page.waitForResponse(r=>r.url().endsWith('/api/settings')&&r.request().method()==='PUT')
        await action()
        assert.ok((await pending).ok())
        await page.getByText('Saved',{exact:true}).first().waitFor()
    }
    await page.goto('/settings')
    await button('Analysis').click()
    const card=page.locator('fieldset').first()
    const select=card.getByLabel('Inference source')
    const url=card.getByLabel('Endpoint URL')
    const pick=(name:string)=>saved(()=>select.selectOption(name))
    for(const [name,base,local] of [
        ['ollama','http://127.0.0.1:11434',true],
        ['cloudtemple','https://api.ai.cloud-temple.com/v1',false],
        ['openai','https://api.openai.com/v1',false],
        ['legacy','http://127.0.0.1:8000/',true],
        ['llamacpp','http://127.0.0.1:8080',true],
    ] as const){
        await pick(name)
        const config=await read()
        assert.equal(await url.inputValue(),base)
        assert.equal(config.boundaries.url,base)
        assert.equal(config.boundaries.local,local)
        assert.equal(config.annotate.provider,'rules')
    }
    await saved(()=>card.getByLabel('Provider key').fill('synthetic-key'))
    assert.ok((await read()).boundaries.hasKey)
    await pick('ollama')
    assert.equal((await read()).boundaries.hasKey,false)
    const custom=fixture.url.origin
    await url.fill('http://remote.invalid')
    await page.getByText('Not saved · Check endpoint URL').waitFor()
    assert.equal((await read()).boundaries.url,'http://127.0.0.1:11434')
    await saved(()=>url.fill(custom))
    await page.reload()
    assert.equal(new URL(page.url()).searchParams.get('tab'),'analysis')
    await url.waitFor()
    assert.equal(await url.inputValue(),custom)
    assert.ok((await card.locator('code').innerText()).includes(custom+'/api/chat'))
    const response=page.waitForResponse(r=>r.url().endsWith('/settings/try'))
    await button('Try boundaries').click()
    assert.ok((await response).ok())
    assert.deepEqual(calls,[custom+'/api/chat'])
    await saved(()=>button('Use default URL').click())
    assert.equal((await read()).boundaries.url,'http://127.0.0.1:11434')
    await saved(()=>page.getByLabel('Inference source').nth(1).selectOption('openai'))
    assert.equal((await read()).annotate.url,'https://api.openai.com/v1')
    await page.evaluate(()=>window.scrollTo(0,0))
    await page.screenshot({path:join(ctx.output,'endpoints.png')})
    await page.setViewportSize({width:390,height:850})
    await page.screenshot({path:join(ctx.output,'endpoints-mobile.png')})
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    await saved(()=>button('Add boundary provider').click())
    const profile=page.locator('details.sheet').last()
    await profile.locator('summary').first().click()
    await saved(()=>profile.getByLabel('Inference source').selectOption('cloudtemple'))
    assert.equal((await read()).profiles?.[0].model.url,'https://api.ai.cloud-temple.com/v1')
    await pick('rules')
    assert.equal(await url.count(),0)
    await pick('ssh')
    await saved(()=>card.getByLabel('SSH host').fill('fixture.example'))
    await saved(()=>card.getByLabel('SSH authentication').selectOption('password'))
    await saved(()=>card.getByLabel('SSH password').fill('synthetic-password'))
    const previous=(await read()).boundaries.ssh
    assert.ok(previous?.hasSecret&&!previous.secret)
    const vault=await import('../src/auth/inference-vault')
    const {db}=await import('../src/store')
    assert.equal(vault.connection((await read()).boundaries).secret,'synthetic-password')
    for(const file of ['config.json','previous-settings.json']){
        const content=await Bun.file(join(ctx.root,file)).text()
        assert.ok(!content.includes('synthetic-password')&&!content.includes('fixture.example'))
    }
    const encrypted=JSON.stringify(db.query('SELECT * FROM ssh_connections').all())
    assert.ok(!encrypted.includes('synthetic-password')&&!encrypted.includes('fixture.example'))
    await saved(()=>card.getByLabel('Inference engine').selectOption('llamacpp'))
    assert.equal(vault.connection((await read()).boundaries).secret,'synthetic-password')
    await saved(()=>card.getByLabel('SSH host').fill('other.example'))
    assert.equal((await read()).boundaries.ssh?.hasSecret,false)
    await saved(()=>card.getByLabel('SSH authentication').selectOption('key'))
    await saved(()=>card.getByLabel('SSH private key').fill('synthetic-private-key'))
    assert.equal(vault.connection((await read()).boundaries).secret,'synthetic-private-key')
    assert.ok(!JSON.stringify(await read()).includes('synthetic-private-key'))
    await page.screenshot({path:join(ctx.output,'ssh-mobile.png')})
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    await pick('rules')
    assert.equal((await read()).boundaries.ssh,undefined)
    assert.deepEqual(ctx.errors,[])
    console.log(JSON.stringify({type:'result',sources:7,profiles:true,credentialCleared:true,calls}))
}finally{await fixture.stop(true);await ctx.close()}
