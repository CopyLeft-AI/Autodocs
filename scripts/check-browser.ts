// External
import {join} from 'node:path'
import {strict as assert} from 'node:assert'
import type {Page} from 'playwright-core'
// Ours
import {test_site,example,observe,type TestSite} from './harness'
import {visit} from './invitation'

/** These are real browser interactions using synthetic data in a separate workspace. */
async function capture(ctx:TestSite,name:string):Promise<void>{
    const page=ctx.page
    await page.evaluate(async()=>{await document.fonts.ready})
    const dimensions=await page.evaluate(()=>({page:document.documentElement.scrollWidth,window:window.innerWidth}))
    const target=join(ctx.output,name+'.png')
    await page.screenshot({path:target,animations:'disabled'})
    console.log(JSON.stringify({type:'artifact',file:target,name,...dimensions}))
    assert.ok(dimensions.page<=dimensions.window+1,'Page overflow in '+name+' '+JSON.stringify(dimensions))
    assert.equal(await page.locator('.notice.danger').count(),0)
}
/** Use a unique display name to find the test upload without inspecting any other database. */
async function edit_upload(ctx:TestSite):Promise<string>{
    const page=ctx.page
    const button=(name:string)=>page.getByRole('button',{name,exact:true})
    await page.goto('/')
    await button('Import').waitFor()
    await capture(ctx,'empty-library')
    await button('Record').click()
    const choice=page.getByRole('dialog',{name:'Record a terminal'})
    assert.match(await choice.locator('pre').last().innerText(),/asciinema rec 'task.cast'/)
    await choice.getByRole('radio',{name:/AutoDocs file/}).check()
    await choice.getByLabel('File name').fill('repair one.cast')
    assert.match(await choice.locator('pre').last().innerText(),/record --output 'repair one.cast'/)
    await choice.getByRole('radio',{name:/Account only/}).check()
    assert.match(await choice.locator('pre').last().innerText(),/record --account$/)
    await choice.getByRole('radio',{name:/Account and file/}).check()
    assert.match(await choice.locator('pre').last().innerText(),/--live --output 'repair one.cast'/)
    await choice.getByLabel('Share keyboard control').check()
    assert.match(await choice.locator('pre').last().innerText(),/--live --control --output 'repair one.cast'/)
    await choice.getByRole('radio',{name:/Account only/}).check()
    await choice.getByRole('radio',{name:/Account and file/}).check()
    assert.equal(await choice.getByLabel('Share keyboard control').isChecked(),false)
    await capture(ctx,'record')
    await page.keyboard.press('Escape')
    await choice.waitFor({state:'hidden'})
    await button('Import').click()
    const sample=[{version:2,width:80,height:22},[0.1,'o','demo$ pwd\r\n'],[1.2,'o','/work/site\r\n'],[3.5,'o','demo$ ls\r\n'],[4.2,'o','site.conf\r\n']].map(v=>JSON.stringify(v)).join('\n')+'\n'
    await page.locator('.drop input').setInputFiles({name:'operator.cast',mimeType:'application/octet-stream',buffer:Buffer.from(sample)})
    await page.getByLabel('Display name').fill('Review the site')
    await button('Preview without saving').click()
    await page.locator('[role=dialog] pre').filter({hasText:'/work/site'}).waitFor()
    await capture(ctx,'upload-preview')
    await button('Import without analysis').click()
    await button('Annotate by hand').click()
    await page.getByRole('dialog').waitFor({state:'hidden'})
    await page.locator('.xterm-screen').waitFor()
    const id=new URL(page.url()).pathname.split('/').pop()!
    assert.deepEqual(await (await ctx.owner.request.get('/api/jobs')).json(),[])
    const time=page.getByLabel('Playhead time')
    await time.fill('00:02.500')
    await time.press('Enter')
    assert.equal(await time.inputValue(),'00:02.500')
    await time.fill('00:01.100')
    await time.press('Escape')
    assert.equal(await time.inputValue(),'00:02.500')
    await time.fill('0.4')
    await time.press('Enter')
    await page.keyboard.press('a')
    assert.equal(await time.inputValue(),'00:00.400')
    assert.match(await page.getByTitle('Set range start').innerText(),/00:00.400/)
    await time.fill('3.4')
    await time.press('Enter')
    await page.keyboard.press('b')
    assert.match(await page.getByTitle('Set range end').innerText(),/00:03.400/)
    await page.keyboard.press('c')
    const text=page.getByLabel('Explanation',{exact:true})
    await text.fill('Check the working directory.')
    await button('Add note').click()
    await button('Accept').waitFor()
    await page.getByText('Saved',{exact:true}).first().waitFor()
    const accepting=page.waitForResponse(r=>r.request().method()==='PATCH'&&r.url().includes('/notes/'))
    await button('Accept').click()
    assert.ok((await accepting).ok())
    const session=await (await ctx.owner.request.get('/api/sessions/'+id)).json()
    assert.equal(session.notes[0].status,'accepted')
    assert.equal(session.notes[0].start,0.4)
    assert.equal(session.notes[0].end,3.4)
    await button('Share').click()
    await page.getByRole('dialog').getByText('Close',{exact:true}).click()
    await page.getByRole('dialog').waitFor({state:'hidden'})
    await button('Interview').click()
    await page.getByLabel('Your own answer').first().fill('Check which files to serve.')
    await button('Save answer').first().click()
    await page.getByText(/1 of .* answered/).waitFor()
    await capture(ctx,'interview')
    await button('Annotate').click()
    await button('Use local rules').click()
    await page.getByText('Analysis saved as a new timeline').waitFor()
    await button('History').click()
    await capture(ctx,'edit-history')
    return id
}
/** A compact phone layout and a wide keyboard layout must expose the same actions. */
async function layouts(ctx:TestSite,id:string,other:string):Promise<void>{
    const page=ctx.page
    const checks=[
        ['/','Library','library'],['/reviews','Review queue','reviews'],['/settings','Settings','account'],
        ['/jobs','Analysis jobs','jobs'],['/evaluate','Model comparisons','compare-models'],['/guides','Guides','guides'],
        ['/search','Find a fix','search']
    ]
    for(const [width,height] of [[1376,900],[390,844]]){
        await page.setViewportSize({width,height})
        const prefix=width+'-'
        for(const [path,name,file] of checks){
            await page.goto(path)
            await page.getByRole('heading',{name,exact:true}).first().waitFor()
            if(path==='/')await page.getByText('Serve the site on port 8080',{exact:true}).first().waitFor()
            await capture(ctx,prefix+file)
            if(path==='/settings'){
                await page.getByRole('button',{name:'Analysis',exact:true}).click()
                await page.getByText('Parallel recordings',{exact:true}).waitFor()
                await capture(ctx,prefix+'settings')
            }
        }
        await page.goto('/sessions/'+id+'?at=34')
        await page.locator('.xterm-screen').waitFor()
        await capture(ctx,prefix+'studio')
        if(width<600){
            await page.locator('.mobile').getByText('Review',{exact:true}).click()
            await page.getByRole('button',{name:'+ Note',exact:true}).waitFor()
            await capture(ctx,prefix+'review')
        }
        await page.goto('/compare/'+id+'/'+other)
        await page.getByLabel('Hide identical steps').waitFor()
        await capture(ctx,prefix+'comparison')
    }
}
/** Always close the guest separately, including on an assertion failure. */
async function live(ctx:TestSite):Promise<void>{
    const page:Page=await ctx.browser.newPage()
    observe(page,ctx.errors)
    page.setDefaultTimeout(90000)
    try{
        const result=await visit({...ctx,page})
        const session=await ctx.owner.request.get('/api/sessions/'+result.id)
        assert.ok(session.ok())
        const saved=await session.json()
        assert.equal(saved.live,false)
        assert.ok(saved.recording.frames.some((v:[number,string,string])=>v[2].includes('site.conf')))
    }finally{await page.close();assert.ok(page.isClosed())}
}

const ctx=await test_site()
try{
    ctx.page.setDefaultTimeout(60000)
    const manual=await edit_upload(ctx)
    const first=await example(ctx)
    const second=await example(ctx,true)
    await layouts(ctx,first,second)
    await live(ctx)
    await ctx.page.goto('/')
    await ctx.page.getByRole('button',{name:'Delete Review the site',exact:true}).click()
    await ctx.page.getByRole('button',{name:'Delete permanently'}).click()
    await ctx.page.getByRole('button',{name:'Delete Review the site',exact:true}).waitFor({state:'hidden'})
    const rows=await (await ctx.owner.request.get('/api/sessions')).json()
    assert.ok(!rows.some((row:{id:string})=>row.id===manual))
    assert.deepEqual(ctx.errors,[])
    console.log(JSON.stringify({type:'result',flow:'browser',status:'pass'}))
}catch(error){
    const file=join(ctx.output,'failure.png')
    await ctx.page.screenshot({path:file})
    console.error(JSON.stringify({type:'error',file,errors:ctx.errors.slice(0,8),screen:(await ctx.page.locator('body').innerText()).slice(0,750)}))
    throw error
}finally{await ctx.close()}
