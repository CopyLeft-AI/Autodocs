// External
import {strict as assert} from 'node:assert'
import {join} from 'node:path'
import type {Page} from 'playwright-core'
// Ours
import type {TestSite} from '../harness'
import {Film} from './film'
import type {GalleryTerminal} from './terminal'

interface SetupFilm{
    ctx:TestSite
    page:Page
    terminal:GalleryTerminal
}

/** Issue a real device token for the isolated gallery account and keep it off the page. */
async function issue_device(ctx:TestSite):Promise<string>{
    const response=await ctx.owner.request.post('/api/devices',{data:{label:'Terminal setup demo',days:1}})
    assert.equal(response.status(),201,'Could not issue the demo terminal token')
    const grant=await response.json() as {token?:unknown}
    assert.ok(typeof grant.token==='string'&&/^[A-Za-z0-9_-]+$/.test(grant.token),'Invalid demo terminal token')
    return grant.token
}

/** Start with a fresh terminal configuration and film the first verified upload. */
export async function film_setup({ctx,page,terminal}:SetupFilm):Promise<void>{
    assert.match(ctx.base,/^http:\/\/127\.0\.0\.1:[0-9]+$/)
    const film=new Film(ctx,page,'terminal-setup')
    await film.frame(.5)
    assert.match(await terminal.execute('autodocs --version',{film}),/autodocs \d+\.\d+\.\d+/)
    await terminal.execute(`export AUTODOCS_SERVER=${ctx.base}`,{film})
    await terminal.execute('autodocs connect',{film,device_token:await issue_device(ctx)})

    await terminal.execute('autodocs record --output first.cast -- echo "service ready"',{film})
    assert.ok((await Bun.file(join(ctx.root,'first.cast')).text()).includes('service ready'))
    assert.match(await terminal.execute('autodocs verify first.cast',{film}),/valid asciicast v2/)
    const upload=await terminal.execute('autodocs import first.cast --title "First recording"',{film})
    assert.ok(upload.includes('Uploaded First recording'),'The first recording was not uploaded')
    assert.ok((await terminal.execute('autodocs list',{film})).includes('First recording'))
    await film.save()
}
