// External
import {strict as assert} from 'node:assert'
// Ours
import {visit} from './invitation'
import {Film} from './gallery/film'
import {test_site,example,observe} from './harness'
import {film_web_start,film_evidence,film_review,film_guides} from './gallery/web'
import {film_terminal} from './gallery/terminal'

const ctx=await test_site()
try{
    await film_web_start(ctx)
    const first=await example(ctx)
    const other=await example(ctx,true)
    await film_evidence(ctx,first)
    await film_review(ctx,first)
    await film_guides(ctx,first,other)
    await film_terminal(ctx)
    const page=await ctx.browser.newPage({viewport:{width:1180,height:768},colorScheme:'dark'})
    observe(page,ctx.errors)
    const live=new Film(ctx,page,'join-live')
    await visit({...ctx,page,frame:seconds=>live.frame(seconds)})
    await live.save()
    await page.close()
    assert.ok(page.isClosed())
    assert.deepEqual(ctx.errors,[])
}finally{await ctx.close()}
