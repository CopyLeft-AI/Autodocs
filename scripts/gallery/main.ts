import {strict as assert} from 'node:assert'
import {join} from 'node:path'
import {observe,type TestSite} from '../harness'
import type {Session} from '../../shared-types/records'
import {Film} from './film'
import {shell} from './terminal'
import {guest_gateway} from './ssh'

/** One continuous recording, watched by a separate unauthenticated browser. */
export async function film_main(ctx:TestSite):Promise<void>{
    const viewport={width:1120,height:768}
    const screen=await ctx.owner.newPage()
    const guest=await ctx.browser.newPage({viewport,colorScheme:'dark'})
    observe(guest,ctx.errors)
    const terminal=await shell({ctx,page:screen,tall:true})
    const relay=await guest_gateway(ctx)
    const film=new Film(ctx,screen,'main')
    const run=(cmd:string)=>terminal.execute(cmd,{film})
    const title='Site port'
    await Bun.write(join(ctx.root,'site.conf'),'listen 80;\n')
    try{
        await film.frame(.8)
        const start=await run('autodocs record --live --control --output fix.cast --title "Site port" -- sh -i')
        const url=start.match(/https?:\/\/[^\s\x1b]+\/join\/[\w-]{43}/)?.[0]
        assert.ok(url&&url.startsWith(ctx.base+'/join/'),start)
        const list=await (await ctx.owner.request.get('/api/sessions')).json() as Session[]
        const id=list.find(item=>item.live&&item.title===title)?.id
        assert.ok(id)
        await run('ls site.conf')
        film.show(guest)
        await guest.goto(url)
        await guest.getByText('Live',{exact:true}).waitFor()
        await guest.locator('.xterm-screen').waitFor()
        await film.click(guest.getByRole('button',{name:'Enable keyboard and paste'}))
        await film.frame(1.7)
        async function from_browser(command:string,expected:string){
            await film.click(guest.locator('.xterm-screen'))
            await guest.keyboard.type(command,{delay:50})
            await guest.waitForFunction(text=>document.querySelector('.xterm-rows')?.textContent?.includes(text),command)
            await film.frame(1.5)
            await guest.keyboard.press('Enter')
            await terminal.receive(expected)
            await guest.waitForFunction(text=>document.querySelector('.xterm-rows')?.textContent?.includes(text),expected)
            await film.frame(2)
            film.show(screen)
            await film.frame(1.5)
        }
        await from_browser('cat site.conf','listen 80;')
        const update="sed -i 's/80;/8080;/' site.conf"
        await run(update)
        const check="grep '^listen' site.conf"
        film.show(guest)
        await guest.waitForFunction(text=>document.querySelector('.xterm-rows')?.textContent?.includes(text),update)
        await film.frame(2)
        await from_browser(check,'listen 8080;')
        await relay.verify(url,start,film)
        film.show(screen)
        await screen.bringToFront()
        await terminal.receive('wc -l < site.conf')
        await film.frame(1.7)
        await run('exit')
        assert.match(await run('autodocs verify fix.cast'),/valid asciicast/)
        await guest.getByText('Recording ended',{exact:true}).waitFor()
        film.show(guest)
        await film.frame(1.4)
        await guest.close()
        await screen.close()
        const page=ctx.page
        await page.bringToFront()
        await page.setViewportSize(viewport)
        film.show(page)
        await page.goto('/')
        const link=page.getByRole('link',{name:title,exact:true})
        await link.waitFor()
        await film.frame(1.6)
        await film.click(link)
        await page.getByLabel('Playhead time').waitFor()
        assert.ok(page.url().endsWith('/sessions/'+id))
        const read=async()=>await (await ctx.owner.request.get('/api/sessions/'+id)).json() as Session
        const session=await read()
        assert.equal(session.live,false)
        let transcript=''
        const frames=session.recording.frames.map(([time,,text])=>({time,text:transcript+=text}))
        const at=(text:string)=>{
            const match=frames.find(f=>f.text.includes(text))
            assert.ok(match,text)
            return match.time
        }
        const notes=[
            [at('cat site.conf'),at(update),'Check the current port in site.conf.'],
            [at(update),at(check),'Change the listener from 80 to 8080.'],
            [at(check),session.duration,'Verify that the saved file says listen 8080.'],
        ] as const
        for(const [start,end,text] of notes){
            const playhead=page.getByLabel('Playhead time')
            for(const [time,label] of [[start,'start'],[end,'end']] as const){
                // Rounding up the last fractional millisecond would exceed the recording.
                await playhead.fill(String(Math.floor(time*1000)/1000))
                await playhead.press('Enter')
                await film.click(page.getByTitle('Set range '+label))
            }
            await film.click(page.getByRole('button',{name:/^C\s+Annotate$/}))
            const explanation=page.getByLabel('Explanation',{exact:true})
            await explanation.fill('')
            for(const chunk of text.match(/.{1,12}/g)??[]){
                await explanation.pressSequentially(chunk)
                await film.frame(.42)
            }
            await film.frame(1.9)
            await film.click(page.getByRole('button',{name:'Add note',exact:true}))
            await page.getByText(text,{exact:true}).first().waitFor()
            assert.ok((await read()).notes.some(note=>note.text===text))
            await film.frame(1.5)
        }
        await page.reload()
        await page.locator('.xterm-screen').waitFor()
        const saved=await read()
        for(const [,,text] of notes)assert.ok(saved.notes.some(n=>n.text===text&&n.end>n.start))
        await film.frame(2.5)
        assert.deepEqual(ctx.errors,[])
        await film.save()
    }finally{
        await relay.close()
        await terminal.close()
        if(!screen.isClosed())await screen.close()
        if(!guest.isClosed())await guest.close()
    }
}
