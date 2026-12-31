// External
import {join,resolve,dirname,basename} from 'node:path'
import {strict as assert} from 'node:assert'
import type {Page} from 'playwright-core'
// Ours
import type {TestSite} from '../harness'
import {Film} from './film'

/** Actual foreground Bash on a pseudoterminal. Feed the original output into xterm.js. */
async function shell(ctx:TestSite,page:Page){
    const binary=resolve(process.env.AUTODOCS_BIN||'runtime/autodocs')
    assert.equal(basename(binary),'autodocs')
    assert.ok(await Bun.file(binary).exists(),'Provide a built AUTODOCS_BIN')
    await page.setViewportSize({width:1120,height:574})
    await page.setContent('<!doctype html><html lang="en"><style>body{background:#0b1725;color:#bfd0e2;font:17px system-ui;margin:0}header{padding:16px 32px;border-bottom:1px solid #264056}main{margin:22px 32px}</style><header>autodocs &nbsp; / &nbsp; Bash</header><main></main></html>')
    await page.addStyleTag({path:'node_modules/@xterm/xterm/css/xterm.css'})
    await page.addScriptTag({path:'node_modules/@xterm/xterm/lib/xterm.js'})
    await page.evaluate(()=>{
        const host=globalThis as unknown as {Terminal: new (options:object)=>import('@xterm/xterm').Terminal;term:import('@xterm/xterm').Terminal}
        host.term=new host.Terminal({cols:86,rows:18,fontSize:20,fontFamily:'Liberation Mono, monospace',lineHeight:1.24,theme:{foreground:'#e6f4ff',background:'#0b1725',green:'#66ecd1',yellow:'#ffd17a',cyan:'#7ed4ff'}})
        host.term.open(document.querySelector('main')!)
    })
    let received='',rendered=0
    const readiness=new Set<()=>void>()
    const decode=new TextDecoder()
    const proc=Bun.spawn(['/bin/bash','--noprofile','--norc','-i'],{cwd:ctx.root,
        env:{PATH:dirname(binary)+':/usr/bin:/bin',HOME:ctx.root,TERM:'xterm-256color',LANG:'C.UTF-8',PS1:'\\[\\e[36m\\]demo ~ \\[\\e[0m\\]$ ',
            HISTFILE:'/dev/null',AUTODOCS_TOKEN:ctx.token,AUTODOCS_CONFIG_DIR:join(ctx.root,'cli-config'),AUTODOCS_SERVER:ctx.base,SHELL:'/bin/bash'},
        terminal:{cols:86,rows:18,data:(_terminal,chunk)=>{
            received+=decode.decode(chunk,{stream:true})
            for(const ready of readiness)ready()
        }}
    })
    const terminal=proc.terminal!
    /** Block on terminal data until the shell has returned or the command has failed. */
    function wait_for(text:string,offset:number):Promise<void>{
        return new Promise((ok,fail)=>{
            const timeout=setTimeout(()=>{readiness.delete(check);fail(new Error('Missing '+text+' in '+received.slice(-500)))},45000)
            function check(){
                if(!received.slice(offset).includes(text))return
                readiness.delete(check);clearTimeout(timeout);ok()
            }
            readiness.add(check);check()
        })
    }
    /** The browser displays only actual bytes produced by Bash or the Rust client. */
    async function flush():Promise<void>{
        const chunk=received.slice(rendered)
        rendered=received.length
        if(!chunk)return
        await page.evaluate(text=>new Promise<void>(ok=>{
            const view=globalThis as unknown as {term:import('@xterm/xterm').Terminal}
            view.term.write(text,ok)
        }),chunk)
    }
    await wait_for('$ ',0)
    await flush()
    async function execute(command:string,film:Film):Promise<string>{
        const index=received.length
        for(const piece of command.match(/.{1,9}/g)??[]){
            terminal.write(piece)
            await wait_for(piece,Math.max(index,received.length-1))
            await flush()
            await film.frame(.12)
        }
        const start=received.length
        terminal.write('\r')
        await wait_for('$ ',start)
        await flush()
        await film.frame(1.7)
        return received.slice(start)
    }
    async function close():Promise<void>{
        terminal.write('exit\r')
        terminal.close()
        await proc.exited
    }
    return {execute,close}
}

/** Demonstrate both local capture and help that depends on a previous real API import. */
export async function film_terminal(ctx:TestSite):Promise<void>{
    const page=await ctx.owner.newPage()
    const terminal=await shell(ctx,page)
    try{
        const capture=new Film(ctx,page,'terminal-record')
        await capture.frame(.5)
        await terminal.execute('autodocs record --output demo.cast -- echo "ready"',capture)
        assert.ok((await Bun.file(join(ctx.root,'demo.cast')).text()).includes('ready'))
        await terminal.execute('autodocs verify demo.cast',capture)
        await terminal.execute('autodocs import demo.cast --title "First check"',capture)
        const list=await terminal.execute('autodocs list',capture)
        assert.ok(list.includes('First check'),list)
        await capture.save()
        const help=new Film(ctx,page,'terminal-help')
        await terminal.execute('clear',help)
        const output=await terminal.execute('autodocs hint "sudo nginx -t"',help)
        assert.match(output,/nginx|listen|8080/i)
        await terminal.execute('autodocs ask "invalid parameter root"',help)
        await help.save()
    }finally{await terminal.close();await page.close()}
}
