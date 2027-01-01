import {strict as assert} from 'node:assert'
import {once} from 'node:events'
import {mkdtempSync,writeFileSync,unlinkSync,readdirSync,rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Server,utils} from 'ssh2'
import {SshTransport} from '../src/analysis/ssh-transport'
import {public_host_key} from '../src/live-ssh/host-key'

/** One loopback server accepts ephemeral test identities and never opens a shell. */
const root=mkdtempSync(join(tmpdir(),'ad-'))
const host=utils.generateKeyPairSync('ed25519')
const client=utils.generateKeyPairSync('ed25519')
const password=crypto.randomUUID()
const authenticated:string[]=[]
const server=new Server({hostKeys:[host.private]},peer=>{
    peer.on('error',()=>peer.end())
    peer.on('authentication',ctx=>{
        if(ctx.username==='fixture'){
            if(ctx.method==='password'&&ctx.password===password){
                authenticated.push(ctx.method)
                return ctx.accept()
            }
            if(ctx.method==='publickey'&&client.public.includes(ctx.key.data.toString('base64'))){
                if(!ctx.signature)return ctx.accept()
                const key=utils.parseKey(client.public)
                if(!(key instanceof Error)&&!Array.isArray(key)&&ctx.blob&&key.verify(ctx.blob,ctx.signature)===true){
                    authenticated.push(ctx.method)
                    return ctx.accept()
                }
            }
        }
        ctx.reject(['password','publickey'])
    })
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const addr=server.address()
assert.ok(addr&&typeof addr!=='string')
const known=join(root,'known_hosts'), config=join(root,'config')
writeFileSync(known,'[127.0.0.1]:'+addr.port+' '+public_host_key(Buffer.from(host.private)).key+'\n')
writeFileSync(config,'Host *\n    GlobalKnownHostsFile /dev/null\n    UserKnownHostsFile '+known+'\n')
process.env.AUTODOCS_SSH_CONFIG=config
process.env.AUTODOCS_SSH_RUNTIME_DIR=root
try{
    for(const auth of ['password','key'] as const){
        const transport=new SshTransport()
        try{
            await transport.connect({host:'127.0.0.1',user:'fixture',port:addr.port,engine:'ollama',
                auth,secret:auth==='key'?client.private:password},AbortSignal.timeout(10000))
            assert.ok(transport.is_alive())
        }finally{await transport.close()}
        assert.deepEqual(readdirSync(root).sort(),['config','known_hosts'])
    }
    assert.deepEqual(authenticated,['password','publickey'])
    console.log(JSON.stringify({type:'result',authenticated,temporaryCredentialsRemoved:true}))
}finally{
    server.close()
    unlinkSync(known)
    unlinkSync(config)
    rmdirSync(root)
}
