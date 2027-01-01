// External
import {join,resolve} from 'node:path'
import {strict as assert} from 'node:assert'
import type {Page} from 'playwright-core'

interface GuestVisit {
    page:Page
    base:string
    root:string
    token?:string
    account?:{email:string;password:string}
    frame?:(seconds:number)=>Promise<void>
}
interface Room {id:string;url:string}

/** Exercise a real PTY and a separate guest browser. The guest has no account cookies. */
export async function visit({page,base,root,token,account,frame}:GuestVisit):Promise<Room>{
    const binary=resolve(process.env.AUTODOCS_BIN||'runtime/autodocs')
    const env={PATH:'/usr/bin:/bin',AUTODOCS_CONFIG_DIR:join(root,'credentials'),AUTODOCS_SERVER:base,TERM:'xterm-256color',
        LANG:'C.UTF-8',SHELL:'/bin/sh',...(token?{AUTODOCS_TOKEN:token}:{})}
    if(account){
        const login=Bun.spawn([binary,'login',account.email,'--password-stdin'],{
            env,cwd:root,stdin:new Blob([account.password+'\n']),stdout:'pipe',stderr:'pipe'})
        assert.equal(await login.exited,0,await new Response(login.stderr).text())
    }
    const filename=join(root,'rehearsal.cast')
    const title='Check the project directory'
    const script='ls -1 examples; exec /bin/sh -i'
    await Bun.write(join(root,'examples','site.conf'),'listen 8080;\n')
    await Bun.write(join(root,'examples','index.html'),'<title>Hello</title>\n')
    let resolve_room!:(room:Room)=>void
    let reject_room!:(err:Error)=>void
    const promise=new Promise<Room>((resolve,reject)=>{resolve_room=resolve;reject_room=reject})
    const decode=new TextDecoder()
    let received=''
    const child=Bun.spawn([binary,'--json','record','--live','--control','--output',filename,'--title',title,'--','/bin/sh','-c',script],{
        cwd:root,env,terminal:{cols:80,rows:18,data:(_,chunk)=>{
            received+=decode.decode(chunk,{stream:true})
            const parts=received.split(/\r*\n/)
            received=parts.pop()!
            for(const line of parts){
                if(!line.startsWith('{'))continue
                try{
                    const event=JSON.parse(line) as {type:string;room?:Room;message?:string}
                    if(event.type==='live'&&event.room)resolve_room(event.room)
                    if(event.message?.includes('Could not open'))reject_room(new Error(event.message))
                }catch{/* PTY output can include text starting with braces */}
            }
        }}
    })
    const timer=setTimeout(()=>reject_room(new Error('Recorder produced no invitation')),60000)
    try{
        const invitation=await Promise.race([promise,child.exited.then(code=>{throw new Error('Recorder exited before inviting a guest, status '+code)})])
        assert.equal(new URL(invitation.url).origin,base)
        assert.ok(new URL(invitation.url).pathname.startsWith('/join/'))
        const feed=page.waitForResponse(async res=>{
            if(!res.url().includes('/api/join/')||res.request().method()!=='GET'||!res.ok())return false
            const body=await res.json() as {control:boolean;rawScreen?:boolean;frames:Array<[number,string,string]>}
            return body.control&&body.rawScreen===true&&body.frames.map(f=>f[2]).join('').includes('site.conf')
        })
        await Promise.all([page.goto(invitation.url,{waitUntil:'domcontentloaded'}),feed])
        await page.getByText('Live',{exact:true}).waitFor()
        await page.locator('.xterm-screen').waitFor()
        await frame?.(1.3)
        await page.getByRole('button',{name:'Enable keyboard and paste'}).click()
        const terminal=page.locator('.xterm-helper-textarea')
        await terminal.evaluate(node=>{if(document.activeElement!==node)throw new Error('Shared terminal did not receive focus')})
        await page.keyboard.type('printf ')
        await page.waitForFunction(()=>document.querySelector('.xterm-rows')?.textContent?.includes('printf'))
        await terminal.evaluate((node,text)=>{
            const clipboardData=new DataTransfer()
            clipboardData.setData('text/plain',text)
            node.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}))
        },"'%s\\n' 'Working directory confirmed.'")
        await page.waitForFunction(()=>document.querySelector('.xterm-rows')?.textContent?.includes("'Working directory confirmed.'"))
        await frame?.(.7)
        await page.keyboard.press('Enter')
        await page.waitForFunction(()=>Array.from(document.querySelectorAll('.xterm-rows > div'))
            .some(row=>row.textContent?.trimEnd().endsWith('Working directory confirmed.')))
        await frame?.(1.3)
        await page.keyboard.type('exit')
        await page.keyboard.press('Enter')
        await page.getByText('Recording ended',{exact:true}).waitFor()
        assert.equal(await child.exited,0)
        assert.ok((await Bun.file(filename).text()).includes('site.conf'))
        const check=Bun.spawn([binary,'verify',filename,'--json'],{cwd:root,env,stderr:'pipe'})
        assert.equal(await check.exited,0,await new Response(check.stderr).text())
        await frame?.(1.8)
        return invitation
    }finally{
        clearTimeout(timer)
        if(child.exitCode===null){child.terminal?.write('\r');child.terminal?.write('\x1dq')}
        child.terminal?.close()
        await child.exited
    }
}
