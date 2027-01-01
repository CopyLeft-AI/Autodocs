import {strict as assert} from 'node:assert'
import {test_site} from './harness'

const ctx=await test_site()
try{
 const {page,owner,errors}=ctx
 page.setDefaultTimeout(6000)
 const cast=[{width:80,height:24,version:2},[0.1,'o','$ '],[1,'i','pwd\r'],[2,'o','pwd\r\n/work\r\n'],[30,'r','94x27'],[31,'o','$ ']].map(v=>JSON.stringify(v)).join('\n')
 const res=await owner.request.post('/api/sessions',{data:{cast,title:'Synthetic working directory'}})
 assert.equal(res.status(),201)
 const path='/api/sessions/'+(await res.json()).id
 const session=await (await owner.request.get(path)).json()
 async function add(text:string,start:number,end:number,parent=''){
    const response=await owner.request.post(path+'/notes',{data:{text,start,end,layer:session.layers[0].id,parent,kind:parent?'step':'goal',tool:parent?'sh':''}})
    assert.equal(response.status(),201,await response.text())
    return (await response.json()).id
 }
 const id=await add('Inspect directory',0,31)
 await add('Run pwd',1,2,id)
 await add('Check response',2,3,id)
 await page.goto(path.slice(4))
 const click=(name:string)=>page.getByRole('button',{name,exact:true}).first().click()
 assert(await page.getByLabel('Short pauses').isChecked())
 await click('Window 80 × 24')
 await page.getByTitle('94 × 27',{exact:true}).first().click()
 await page.getByRole('button',{name:'Window 94 × 27'}).waitFor()
 await click('Tree')
 await page.getByText('Run pwd',{exact:false}).first().click()
 await page.keyboard.press('a')
 await page.keyboard.press('e')
 await click('Graphs')
 await click('Goal map')
 await page.getByText('Inspect directory',{exact:false}).first().waitFor()
 await click('Steps per tool')
 await page.locator('summary').filter({hasText:'sh · 2 steps'}).click()
 await click('Queue')
 await page.locator('summary').filter({hasText:'Annotation game'}).click()
 await click('Yes')
 await page.getByText('+5 points',{exact:true}).waitFor()
 await page.goto('/settings?tab=account')
 await page.getByText('5 points · guest',{exact:true}).waitFor()
 assert.deepEqual(errors,[])
 console.log(JSON.stringify({type:'result',flow:'conversation review',score:5}))
}finally{await ctx.close()}
