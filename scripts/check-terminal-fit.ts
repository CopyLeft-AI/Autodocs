import {strict as assert} from 'node:assert'
import {join,resolve} from 'node:path'
import type {Page} from 'playwright-core'
import type {Frame,Session} from '../shared-types/records'
import {observe,test_site} from './harness'

const columns=86,rows=25
const edge='FIRST '+'.'.repeat(columns-10)+'EDGE'
const next='NEXT LINE'

async function check_grid(page:Page,name:string,lines:string[],height=rows,restored?:number){
    await page.waitForFunction(({lines,height,restored})=>{
        const grid=document.querySelector<HTMLElement>('.xterm-screen')
        const host=grid?.closest<HTMLElement>('.terminal')
        if(!grid||!host||grid.offsetWidth===0)return false
        const elements=Array.from(grid.querySelectorAll<HTMLElement>('.xterm-rows > div'))
        const output=elements.map(row=>row.textContent?.replaceAll('\u00a0',' ').trimEnd())
        const start=output.indexOf(lines[0])
        return start>=0&&lines.every((line,index)=>output[start+index]===line)&&output.length===height
            &&elements.every(row=>row.scrollWidth<=row.clientWidth+1)&&host.scrollWidth<=host.clientWidth+1
            &&(restored===undefined||grid.offsetWidth===restored)
    },{lines,height,restored})
    const grid=await page.locator('.xterm-screen').evaluate(element=>{
        const host=element.closest('.terminal')!,bounds=element.getBoundingClientRect()
        const end=element.querySelector('.xterm-rows > div:last-child')!.getBoundingClientRect().bottom
        return {width:bounds.width,height:bounds.height,visibleWidth:host.clientWidth,scrollWidth:host.scrollWidth,
            lastRowBottom:Math.round(end-bounds.top)}
    })
    assert.ok(grid.lastRowBottom<=grid.height+1,JSON.stringify(grid))
    console.log(JSON.stringify({type:'result',name,viewport:page.viewportSize(),...grid}))
    return grid.width
}

const ctx=await test_site()
const binary=resolve(process.env.AUTODOCS_BIN??'runtime/autodocs')
const local=join(ctx.root,'terminal-fit.cast')
let stdout=''
const notices=new Set<()=>void>()
const child=Bun.spawn([binary,'--json','record','--live','--output',local,'--title','Terminal grid fixture','--','sh','-c',
    `stty size; stty -echo; printf '%s\\n' '${edge}' '${next}'; read -r finish`],{
    cwd:ctx.root,
    env:{...process.env,TERM:'xterm-256color',AUTODOCS_CONFIG_DIR:join(ctx.root,'cli-config'),AUTODOCS_SERVER:ctx.base,AUTODOCS_TOKEN:ctx.token},
    terminal:{cols:columns,rows,data:(_terminal,data)=>{
        stdout+=Buffer.from(data).toString('utf8')
        for(const notice of notices)notice()
    }}
})

try{
    const url=await new Promise<string>((ok,fail)=>{
        const timer=setTimeout(()=>{notices.delete(check);fail(new Error('The Rust recorder did not open a live room'))},15000)
        function check(){
            const lines=stdout.split(/\r*\n/)
            stdout=lines.pop()!
            for(const line of lines){
                if(!line.startsWith('{'))continue
                const event=JSON.parse(line) as {type:string;room?:{url:string}}
                if(event.type!=='live'||!event.room)continue
                notices.delete(check);clearTimeout(timer);ok(event.room.url)
                return
            }
        }
        notices.add(check);check()
    })
    const guest=await ctx.browser.newPage({viewport:{width:1120,height:768},colorScheme:'dark'})
    observe(guest,ctx.errors)
    await guest.goto(url)
    await guest.getByText('Live',{exact:true}).waitFor()
    const original=[`${rows} ${columns}`,edge,next]
    const desktop=await check_grid(guest,'live desktop',original)
    await guest.setViewportSize({width:390,height:844})
    const phone=await check_grid(guest,'live phone',original)
    assert.ok(phone<desktop)
    await guest.setViewportSize({width:1120,height:768})
    await check_grid(guest,'live desktop restored',original,rows,desktop)
    await guest.screenshot({path:join(ctx.output,'terminal-live-desktop.png'),animations:'disabled'})

    child.terminal!.write('done\r')
    assert.equal(await child.exited,0)
    await guest.getByText('Recording ended',{exact:true}).waitFor()
    const [header,...localFrames]=(await Bun.file(local).text()).trimEnd().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual([header.width,header.height],[columns,rows])
    assert.ok((localFrames as Frame[]).filter(f=>f[1]==='o').map(f=>f[2]).join('').includes(edge+'\r\n'+next+'\r\n'))
    const sessions=await (await ctx.owner.request.get('/api/sessions')).json() as Session[]
    const session=sessions.find(session=>session.title==='Terminal grid fixture')!
    assert.ok(session?.id)

    const {page}=ctx
    await page.setViewportSize({width:1720,height:900})
    await page.goto('/sessions/'+session.id+'?at='+session.duration)
    await page.getByRole('button',{name:'+ Note',exact:true}).click()
    const editor=page.getByLabel('Explanation',{exact:true})
    await editor.waitFor()
    const wide=await check_grid(page,'annotation editor wide',original)
    await page.setViewportSize({width:1120,height:768})
    await editor.waitFor()
    const narrow=await check_grid(page,'annotation editor narrow',original)
    assert.ok(narrow<wide)
    await page.screenshot({path:join(ctx.output,'terminal-editor-desktop.png'),animations:'disabled'})
    await page.setViewportSize({width:390,height:844})
    await page.locator('.mobile').getByRole('button',{name:'Review',exact:true}).click()
    await editor.waitFor()
    await page.locator('.mobile').getByRole('button',{name:'Replay',exact:true}).click()
    assert.ok(await check_grid(page,'annotation draft phone replay',original)<narrow)
    await page.screenshot({path:join(ctx.output,'terminal-editor-phone.png'),animations:'disabled'})
    await page.setViewportSize({width:1720,height:900})
    await editor.waitFor()
    await check_grid(page,'annotation editor wide restored',original,rows,wide)

    const saved=await ctx.owner.request.get('/api/sessions/'+session.id+'/cast')
    assert.ok(saved.ok())
    const cast=await saved.text()
    const savedOutput=cast.trimEnd().split('\n').slice(1).map(line=>JSON.parse(line) as Frame)
        .filter(f=>f[1]==='o').map(f=>f[2]).join('')
    assert.ok(savedOutput.includes(edge+'\r\n'+next+'\r\n'))
    const imported=await ctx.owner.request.post('/api/sessions',{data:{cast,title:'Reimported terminal grid'}})
    assert.ok(imported.ok(),await imported.text())
    const {id}=await imported.json()
    await page.goto('/sessions/'+id+'?at='+session.duration)
    await check_grid(page,'exported live cast reimported',original)

    const resize=await ctx.owner.request.post('/api/sessions',{data:{title:'Raw cast line feeds',cast:[
        {version:2,width:columns,height:rows},[.1,'r','94x27'],[.2,'o','RAW\nINDENTED']
    ].map(row=>JSON.stringify(row)).join('\n')}})
    assert.ok(resize.ok(),await resize.text())
    await page.goto('/sessions/'+(await resize.json()).id+'?at=0.2')
    await check_grid(page,'recorded resize and raw line feed',['RAW','   INDENTED'],27)

    const split=await ctx.owner.request.post('/api/live',{data:{title:'Split line feed',header:{version:2,width:columns,height:rows}}})
    assert.ok(split.ok(),await split.text())
    const splitId=(await split.json()).id
    const first=await ctx.owner.request.post('/api/live/'+splitId,{data:{seq:0,frames:[[0,'o','SPLIT\r']]}})
    assert.ok(first.ok(),await first.text())
    const second=await ctx.owner.request.post('/api/live/'+splitId,{data:{seq:1,frames:[[.1,'m','checkpoint'],[.2,'o','\nNEXT\n\nEND']],done:true}})
    assert.ok(second.ok(),await second.text())
    const splitExport=await ctx.owner.request.get('/api/sessions/'+splitId+'/cast')
    assert.ok(splitExport.ok(),await splitExport.text())
    const splitFrames=(await splitExport.text()).trimEnd().split('\n').slice(1).map(line=>JSON.parse(line))
    assert.deepEqual(splitFrames,[[0,'o','SPLIT\r'],[.1,'m','checkpoint'],[.2,'o','\nNEXT\r\n\r\nEND']])
    assert.deepEqual(ctx.errors,[])
}finally{
    child.terminal?.close()
    if(child.exitCode===null)child.kill()
    await child.exited
    await ctx.close()
}
