import {strict as assert} from 'node:assert'
import {join} from 'node:path'
import {observe,type TestSite} from '../harness'
import type {Session} from '../../shared-types/records'
import {Film} from './film'
import {shell} from './terminal'

/** One continuous recording, watched by a separate unauthenticated browser. */
export async function film_main(ctx:TestSite):Promise<void>{
    const viewport={width:1120,height:768}
    const screen=await ctx.owner.newPage()
    const guest=await ctx.browser.newPage({viewport,colorScheme:'dark'})
    observe(guest,ctx.errors)
    const terminal=await shell({ctx,page:screen,tall:true})
    const film=new Film(ctx,screen,'main')
    const run=(cmd:string)=>terminal.execute(cmd,{film})
    const title='Fix the site port'
    await Bun.write(join(ctx.root,'site.conf'),'listen 80;\n')
    try{
        await film.frame(.8)
        const start=await run('autodocs record --live --output fix.cast --title "Fix the site port" -- sh -i')
        const url=start.match(/Browser join URL (https?:\/\/\S+)/)?.[1]
        assert.ok(url&&url.startsWith(ctx.base+'/join/'),start)
        const list=await run('autodocs list')
        const id=list.match(/[a-f0-9-]{36}/)?.[0]
        assert.ok(id&&list.includes(title),list)
        await run('room='+id)
        assert.match(await run('cat site.conf'),/listen 80;/)
        film.show(guest)
        await guest.goto(url)
        await guest.getByText('Live',{exact:true}).waitFor()
        await guest.locator('.xterm-screen').waitFor()
        await film.frame(1.7)
        await guest.getByLabel('Name',{exact:true}).fill('Sam')
        const input=guest.getByLabel('Message',{exact:true})
        const question='Can we use port 8080?'
        await input.pressSequentially(question)
        await film.frame(1.4)
        await film.click(guest.getByRole('button',{name:'Send',exact:true}))
        await guest.getByText(question,{exact:true}).waitFor()
        await film.frame(1.4)
        film.show(screen)
        assert.ok((await run('autodocs live messages "$room"')).includes(question))
        const reply='Yes, changing site.conf now.'
        await run('autodocs live chat "$room" "'+reply+'"')
        film.show(guest)
        await guest.getByText(reply,{exact:true}).waitFor()
        await film.frame(2.2)
        film.show(screen)
        const update="sed -i 's/80;/8080;/' site.conf"
        await run(update)
        const check="grep '^listen' site.conf"
        assert.match(await run(check),/listen 8080;/)
        film.show(guest)
        await guest.waitForFunction(()=>document.querySelector('.xterm-rows')?.textContent?.includes('listen 8080;'))
        await film.frame(2.3)
        film.show(screen)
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
            [at('cat site.conf'),at(question),'Check the current port in site.conf.'],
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
        await terminal.close()
        if(!screen.isClosed())await screen.close()
        if(!guest.isClosed())await guest.close()
    }
}
