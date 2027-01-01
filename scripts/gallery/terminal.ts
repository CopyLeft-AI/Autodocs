// External
import {join,resolve,dirname,basename} from 'node:path'
import {strict as assert} from 'node:assert'
import type {Page} from 'playwright-core'
// Ours
import type {TestSite} from '../harness'
import {Film} from './film'
import {film_setup} from './setup'

interface TerminalCommand{
    film:Film
    device_token?:string
}

export interface GalleryTerminal{
    receive:(text:string)=>Promise<void>
    execute:(command:string,options:TerminalCommand)=>Promise<string>
    close:()=>Promise<void>
}

interface ShellOptions{
    ctx:TestSite
    page:Page
    setup?:boolean
    tall?:boolean
}

export async function display(page:Page,tall:boolean){
    await page.setViewportSize({width:1120,height:tall?768:574})
    await page.setContent('<!doctype html><html lang="en"><style>body{background:#0b1725;color:#bfd0e2;font:17px system-ui;margin:0}header{padding:16px 32px;border-bottom:1px solid #264056}main{margin:22px 32px}</style><header>autodocs &nbsp; / &nbsp; Bash</header><main></main></html>')
    await page.addStyleTag({path:'node_modules/@xterm/xterm/css/xterm.css'})
    await page.addScriptTag({path:'node_modules/@xterm/xterm/lib/xterm.js'})
    const rows=tall?25:18
    await page.evaluate(rows=>{
        const host=globalThis as unknown as {Terminal: new (options:object)=>import('@xterm/xterm').Terminal;term:import('@xterm/xterm').Terminal}
        host.term=new host.Terminal({cols:86,rows,fontSize:20,fontFamily:'Liberation Mono, monospace',lineHeight:1.24,theme:{foreground:'#e6f4ff',background:'#0b1725',green:'#66ecd1',yellow:'#ffd17a',cyan:'#7ed4ff'}})
        host.term.open(document.querySelector('main')!)
    },rows)
    return rows
}

export async function output(page:Page,chunk:string):Promise<void>{
        await page.evaluate(text=>new Promise<void>(ok=>{
            const view=globalThis as unknown as {term:import('@xterm/xterm').Terminal}
            view.term.write(text,ok)
        }),chunk)
}

/** Actual foreground Bash on a pseudoterminal. Feed the original output into xterm.js. */
export async function shell({ctx,page,setup=false,tall=false}:ShellOptions):Promise<GalleryTerminal>{
    const binary=resolve(process.env.AUTODOCS_BIN||'runtime/autodocs')
    assert.equal(basename(binary),'autodocs')
    assert.ok(await Bun.file(binary).exists(),'Provide a built AUTODOCS_BIN')
    const rows=await display(page,tall)
    let received='',rendered=0
    let device_token:string|undefined
    const readiness=new Set<()=>void>()
    const decode=new TextDecoder()
    const proc=Bun.spawn(['/bin/bash','--noprofile','--norc','-i'],{cwd:ctx.root,
        env:{PATH:dirname(binary)+':/usr/bin:/bin',HOME:ctx.root,TERM:'xterm-256color',LANG:'C.UTF-8',PS1:tall?'site $ ':'\\[\\e[36m\\]demo ~ \\[\\e[0m\\]$ ',
            HISTFILE:'/dev/null',AUTODOCS_CONFIG_DIR:join(ctx.root,setup?'cli-setup-config':'cli-config'),SHELL:'/bin/bash',
            ...(setup?{}:{AUTODOCS_TOKEN:ctx.token,AUTODOCS_SERVER:ctx.base})},
        terminal:{cols:86,rows,data:(_terminal,chunk)=>{
            received+=decode.decode(chunk,{stream:true})
            for(const ready of readiness)ready()
        }}
    })
    const terminal=proc.terminal!
    /** Wait for a terminal transition without copying the terminal transcript into errors. */
    function wait_for(text:string,offset:number):Promise<void>{
        return new Promise((ok,fail)=>{
            const timeout=setTimeout(()=>{readiness.delete(check);fail(new Error('Terminal did not show '+text))},45000)
            function check(){
                if(!received.slice(offset).includes(text))return
                readiness.delete(check);clearTimeout(timeout);ok()
            }
            readiness.add(check);check()
        })
    }
    /** The browser displays only actual bytes produced by Bash or the Rust client. */
    async function flush():Promise<void>{
        assert.ok(!device_token||!received.includes(device_token),'The terminal echoed its device token')
        const chunk=received.slice(rendered)
        rendered=received.length
        if(!chunk)return
        await output(page,chunk)
    }
    await wait_for('$ ',0)
    await flush()
    /** Film a command and, for device sign-in, paste its credential at the real no-echo prompt. */
    async function execute(command:string,{film,device_token:token}:TerminalCommand):Promise<string>{
        for(const piece of command.match(/.{1,9}/g)??[]){
            const index=received.length
            terminal.write(piece)
            await wait_for(piece,index)
            await flush()
            await film.frame(.32)
        }
        await film.frame(Math.max(.9,command.length/40))
        const start=received.length
        terminal.write('\r')
        if(token!==undefined){
            device_token=token
            await wait_for('Paste your AutoDocs terminal token > ',start)
            await flush()
            await film.frame(1.2)
            const response_start=received.length
            terminal.write(token+'\r')
            await wait_for('$ ',response_start)
            assert.ok(/^[\r\n]*Connected as /.test(received.slice(response_start)),
                'Expected a successful connection with no echoed device token')
        }
        await wait_for('$ ',start)
        await flush()
        await film.frame(command.includes(' hint ')||command.includes(' ask ')?3.8:1.85)
        return received.slice(start)
    }
    /** Close the shell created for this terminal page. */
    async function close():Promise<void>{
        terminal.write('exit\r')
        terminal.close()
        await proc.exited
    }
    async function receive(text:string){
        await wait_for(text,rendered)
        await wait_for('$ ',received.lastIndexOf(text)+text.length)
        await flush()
    }
    return {execute,close,receive}
}

/** Film the existing recording and help flows, then a fresh device setup. */
export async function film_terminal(ctx:TestSite):Promise<void>{
    const page=await ctx.owner.newPage()
    const terminal=await shell({ctx,page})
    try{
        const capture=new Film(ctx,page,'terminal-record')
        await capture.frame(.5)
        await terminal.execute('autodocs record --output demo.cast -- echo "ready"',{film:capture})
        assert.ok((await Bun.file(join(ctx.root,'demo.cast')).text()).includes('ready'))
        await terminal.execute('autodocs verify demo.cast',{film:capture})
        await terminal.execute('autodocs import demo.cast --title "First check"',{film:capture})
        const list=await terminal.execute('autodocs list',{film:capture})
        assert.ok(list.includes('First check'),list)
        await capture.save()
        const help=new Film(ctx,page,'terminal-help')
        await terminal.execute('clear',{film:help})
        const output=await terminal.execute('autodocs hint "sudo nginx -t"',{film:help})
        assert.match(output,/nginx|listen|8080/i)
        await terminal.execute('autodocs ask "invalid parameter root"',{film:help})
        await help.save()
    }finally{await terminal.close();await page.close()}
    const setup_page=await ctx.owner.newPage()
    try{
        const setup_terminal=await shell({ctx,page:setup_page,setup:true})
        try{await film_setup({ctx,page:setup_page,terminal:setup_terminal})}
        finally{await setup_terminal.close()}
    }finally{await setup_page.close()}
}
