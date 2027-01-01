import {strict as assert} from 'node:assert'
import type {TestSite} from '../harness'
import type {Session} from '../../shared-types/records'
import {Film} from './film'

/** One synthetic troubleshooting session, reviewed through three separate editor workflows. */
export async function filmReviewTools(ctx:TestSite):Promise<void>{
    const {page,owner}=ctx
    page.setDefaultTimeout(8000)
    await page.setViewportSize({width:1536,height:1080})
    const cast=[
        {version:2,width:76,height:18},
        [.1,'o','site $ '],[1,'i','curl localhost:80\r'],
        [1,'o','curl localhost:80\r\n\x1b[31mConnection refused\x1b[0m\r\nsite $ '],
        [4,'i','cat site.conf\r'],[4.1,'o','cat site.conf\r\nlisten 8080;\r\nsite $ '],
        [124,'r','92x22'],[125,'i','curl localhost:8080\r'],
        [125,'o','curl localhost:8080\r\n\x1b[32mService healthy\x1b[0m\r\nsite $ '],[128,'o','\r\n']
    ].map(f=>JSON.stringify(f)).join('\n')
    const res=await owner.request.post('/api/sessions',{data:{cast,title:'Find the right port',consent:'synthetic'}})
    assert.equal(res.status(),201)
    const path='/api/sessions/'+(await res.json()).id
    const read=async():Promise<Session>=>await (await owner.request.get(path)).json()
    const layer=(await read()).layers[0].id
    async function add(text:string,start:number,end:number,kind:string,parent='',tool='',result='unknown'){
        const response=await owner.request.post(path+'/notes',{data:{text,start,end,layer,parent,kind,tool,result,...(kind==='goal'?{goal:text}:{})}})
        assert.equal(response.status(),201,await response.text())
        return (await response.json()).id
    }
    const root=await add('Reach the service',0,128,'goal','','','success')
    const inspect=await add('Find the port',0,5,'goal',root)
    const failed=await add('Try port 80',1,2,'mistake',inspect,'curl','failure')
    await add('Find port 8080',4.1,5,'step',inspect,'cat','success')
    await add('Retry on port 8080',125,126,'fix',root,'curl','success')
    const button=(name:string)=>page.getByRole('button',{name,exact:true}).first()
    const open=async()=>{
        await page.goto(path.slice(4)+'?at=126')
        await page.locator('.xterm-rows').getByText('Service healthy',{exact:false}).first().waitFor()
    }
    await open()
    const graph=new Film(ctx,page,'goal-map')
    const detail={x:0,y:64,width:880,height:660}
    graph.clip=detail
    await graph.frame(1.6)
    await graph.click(button('Tree'))
    await graph.frame(2.2)
    await graph.click(button('Graphs'))
    await graph.frame(2.4)
    await graph.click(page.locator('.events button').filter({hasText:'Try port 80'}))
    await graph.frame(2)
    await graph.click(page.locator('.events button').filter({hasText:'Retry on port 8080'}))
    await graph.frame(2)
    await graph.click(button('Goal map'))
    const goals=page.locator('.goals')
    assert.equal(await goals.locator('div').count(),2)
    await graph.frame(2)
    await goals.evaluate(node=>{node.scrollLeft=node.scrollWidth})
    await graph.frame(2.4)
    await graph.click(button('Steps per tool'))
    await graph.click(page.locator('summary').filter({hasText:'curl · 2 steps'}))
    await graph.frame(2.5)
    await graph.save()

    await page.setViewportSize({width:1216,height:864})
    await open()
    const time=new Film(ctx,page,'short-pauses')
    const short=page.getByLabel('Short pauses')
    assert.ok(await short.isChecked())
    await time.click(short)
    await time.frame(2)
    await time.click(short)
    await time.frame(2)
    await time.click(button('Window 92 × 22'))
    await time.frame(1.6)
    await time.click(page.getByTitle('76 × 18',{exact:true}))
    await button('Window 76 × 18').waitFor()
    await time.frame(1.6)
    await time.click(page.getByTitle('92 × 22',{exact:true}))
    await button('Window 92 × 22').waitFor()
    await time.frame(1.7)
    await time.click(button('Tree'))
    await time.click(page.locator('button.line').filter({hasText:'Retry on port 8080'}))
    await time.frame(2)
    await page.keyboard.press('a')
    await time.frame(1.5)
    await page.keyboard.press('e')
    await time.frame(2)
    await time.save()

    await page.setViewportSize({width:1536,height:1080})
    await open()
    const game=new Film(ctx,page,'annotation-game')
    game.clip=detail
    await game.click(button('Queue'))
    await game.frame(1.1)
    await game.click(page.locator('summary').filter({hasText:'Annotation game'}))
    const panel=page.locator('details').filter({hasText:'Annotation game'}).first()
    await game.click(panel.getByRole('button',{name:/Try port 80/}))
    await game.frame(2.2)
    await game.click(button('Yes'))
    const text=panel.locator('input[name=value]')
    await text.waitFor()
    await game.frame(1.8)
    await text.fill('Port 80')
    await game.frame(.45)
    const correction='Port 80 refused.'
    await text.fill(correction)
    await game.frame(2.2)
    await game.click(button('Confirm or correct'))
    await panel.getByText('+15 points',{exact:true}).waitFor()
    await game.frame(1.6)
    await game.click(button('error'))
    await panel.getByText('+5 points',{exact:true}).waitFor()
    await game.frame(1.8)
    assert.equal((await read()).notes.find(n=>n.id===failed)?.text,correction)
    await page.goto('/settings?tab=account')
    await page.getByText('25 points · guest',{exact:true}).waitFor()
    const score=await page.getByText('25 points · guest',{exact:true}).boundingBox()
    assert.ok(score)
    game.clip={...detail,x:Math.max(0,Math.min(656,Math.round(score.x-100))),y:Math.max(0,Math.min(420,Math.round(score.y-300)))}
    await game.frame(2.6)
    await game.save()
    assert.deepEqual(ctx.errors,[])
}
