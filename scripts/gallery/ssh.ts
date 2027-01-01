import {once} from 'node:events'
import {join} from 'node:path'
import {strict as assert} from 'node:assert'
import {create_gateway} from '../../src/live-ssh/gateway'
import {load_host_key,public_host_key} from '../../src/live-ssh/host-key'
import type {TestSite} from '../harness'
import type {Film} from './film'
import {display,output} from './terminal'

/** Join the same disposable terminal from the system OpenSSH client. */
export async function guest_gateway(ctx:TestSite){
    const key=load_host_key(join(ctx.root,'gateway','host_key'))
    const gateway=create_gateway({api:new URL(ctx.base),key})
    gateway.server.listen(0,'127.0.0.1')
    await once(gateway.server,'listening')
    const address=gateway.server.address()
    assert.ok(address&&typeof address!=='string')
    const known=join(ctx.root,'known_hosts')
    await Bun.write(known,'[127.0.0.1]:'+address.port+' '+public_host_key(key).key+'\n')
    process.env.AUTODOCS_SSH_JOIN_ADDRESS='127.0.0.1:'+address.port
    let guest:ReturnType<typeof Bun.spawn>|undefined
    return {
        async verify(url:string,start:string,film:Film){
            const invitation=new URL(url).pathname.split('/').pop()!
            const destination=invitation+'@127.0.0.1'
            assert.ok(start.includes('ssh -p '+address.port+' '+destination))
            const page=await ctx.owner.newPage()
            await display(page,true)
            await page.locator('header').evaluate((node,command)=>{node.textContent=command},'SSH guest   /   ssh -p '+address.port+' '+destination)
            film.show(page)
            const child=Bun.spawn(['ssh','-tt','-F','/dev/null','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
                '-o','UserKnownHostsFile='+known,'-p',String(address.port),'--',destination],{stdin:'pipe',stdout:'pipe',stderr:'inherit'})
            guest=child
            const reader=child.stdout.pipeThrough(new TextDecoderStream()).getReader()
            let text=''
            const timer=setTimeout(()=>child.kill(),20000)
            try{
                async function until(marker:string){
                    while(!text.includes(marker)){
                        const row=await reader.read()
                        assert.ok(!row.done,'OpenSSH guest disconnected before '+marker)
                        text+=row.value
                        await output(page,row.value)
                    }
                }
                await until('listen 8080;')
                await film.frame(1.6)
                child.stdin.write('wc -l < site.conf')
                await child.stdin.flush()
                await until('wc -l < site.conf')
                await film.frame(1.6)
                child.stdin.write('\r')
                await child.stdin.flush()
                await until('\n1\r')
                await film.frame(1.8)
            }finally{clearTimeout(timer);reader.releaseLock();await page.close()}
        },
        async close(){
            delete process.env.AUTODOCS_SSH_JOIN_ADDRESS
            if(guest?.exitCode===null)guest.kill()
            await gateway.close()
        }
    }
}
