// External
import {strict as assert} from 'node:assert'
// Ours
import type {Frame,Session} from '../../shared-types/records'
import type {TestSite} from '../harness'
import {Film} from './film'

/** Record the first import and manual annotation in an empty library. */
export async function film_web_start(ctx:TestSite):Promise<void>{
    const page=ctx.page,film=new Film(ctx,page,'web-start')
    const button=(name:string)=>page.getByRole('button',{name,exact:true})
    const events:Frame[]=[
        [0.1,'o','demo$ pwd\r\n'],
        [1.2,'o','/work/site\r\n'],
        [3.5,'o','demo$ ls\r\n'],
        [4.2,'o','site.conf\r\n'],
    ]
    const cast=[{version:2,width:80,height:22},...events].map(event=>JSON.stringify(event)).join('\n')+'\n'

    await page.goto('/')
    await button('Import').waitFor()
    await film.frame(1)
    await film.click(button('Import'))
    const dialog=page.getByRole('dialog',{name:'Import recordings'})
    await dialog.waitFor()
    await film.frame(.8)
    await dialog.locator('.drop input').setInputFiles({name:'site-review.cast',mimeType:'application/octet-stream',buffer:Buffer.from(cast)})
    const title='Review the site configuration'
    await dialog.getByLabel('Display name').fill(title)
    await film.frame(1.1)
    await film.click(button('Preview without saving'))
    await dialog.locator('pre').filter({hasText:'/work/site'}).waitFor()
    await film.frame(1.7)
    await film.click(button('Import without analysis'))
    await film.click(button('Annotate by hand'))
    await page.getByRole('dialog').waitFor({state:'hidden'})
    await page.locator('.xterm-screen').waitFor()

    const playhead=page.getByLabel('Playhead time')
    await playhead.fill('0.4')
    await playhead.press('Enter')
    await film.click(page.getByTitle('Set range start'))
    await playhead.fill('3.4')
    await playhead.press('Enter')
    await film.click(page.getByTitle('Set range end'))
    await film.click(page.getByRole('button',{name:/^C\s+Annotate$/}))
    const explanation=page.getByLabel('Explanation',{exact:true})
    const note='Confirm the working directory with pwd.'
    await explanation.pressSequentially(note)
    await film.frame(1.4)
    await film.click(button('Add note'))
    await page.getByText('Saved',{exact:true}).first().waitFor()

    const id=new URL(page.url()).pathname.split('/').pop()
    assert.ok(id)
    const response=await ctx.owner.request.get('/api/sessions/'+id)
    assert.ok(response.ok())
    const session=await response.json() as Session
    assert.equal(session.title,title)
    assert.equal(session.notes.length,1)
    const saved=session.notes[0]
    assert.deepEqual({text:saved.text,start:saved.start,end:saved.end},{text:note,start:0.4,end:3.4})
    await film.frame(2.2)
    await film.save()
}

/** Walk from a reported error into the exact repair and alternate views. */
export async function film_evidence(ctx:TestSite,id:string):Promise<void>{
    const page=ctx.page,film=new Film(ctx,page,'find-a-fix')
    await page.goto('/search')
    const query=page.getByLabel('Query',{exact:true})
    await query.waitFor()
    await film.frame(.8)
    for(const text of ['invalid',' parameter',' "root"']){
        await query.pressSequentially(text)
        await film.frame(.45)
    }
    await film.frame(1.3)
    await film.click(page.getByRole('button',{name:'Find evidence'}))
    const result=page.locator('article.hit').filter({hasText:'nginx -t'}).filter({hasText:'Repeated at'}).first()
    await result.waitFor()
    await film.frame(1.8)
    await film.click(result.locator('a').first())
    await page.getByLabel('Playhead time').waitFor()
    assert.ok(page.url().includes(id),'The hit must open the original recording')
    await page.locator('.xterm-screen').waitFor()
    await film.frame(1.7)
    await film.click(page.getByRole('button',{name:'File edits',exact:true}))
    await film.frame(1.6)
    await film.click(page.getByRole('button',{name:'Event XML',exact:true}))
    await film.frame(1.8)
    await film.save()
}

/** Record manual annotation of the exact failure, then a multiple-choice interview. */
export async function film_review(ctx:TestSite,id:string):Promise<void>{
    const page=ctx.page,film=new Film(ctx,page,'review')
    await page.goto('/sessions/'+id+'?at=34')
    const step=page.locator('button.line.bad').filter({hasText:'nginx -t'}).first()
    await step.waitFor()
    await film.click(step)
    await film.frame(.85)
    await film.click(page.getByRole('button',{name:'+ Note',exact:true}))
    const field=page.getByLabel('Explanation',{exact:true})
    for(const text of ['The error mentions root.',' Check the semicolon',' after listen 8080.']){
        await field.pressSequentially(text)
        await film.frame(.8)
    }
    await film.frame(2.4)
    await film.click(page.getByRole('button',{name:'Add note',exact:true}))
    await page.getByRole('button',{name:'Accept',exact:true}).waitFor()
    await film.frame(1.3)
    await film.click(page.getByRole('button',{name:'Accept',exact:true}))
    await page.getByText('Saved',{exact:true}).first().waitFor()
    await film.click(page.getByRole('button',{name:'Interview',exact:true}))
    await film.frame(1.4)
    await film.click(page.getByRole('button',{name:/Change a configuration/}).first())
    await page.getByText(/1 of .* answered/).waitFor()
    await film.frame(1.4)
    await film.save()
}

/** Combine independent repeats into a procedure, preserving troubleshooting evidence. */
export async function film_guides(ctx:TestSite,first:string,other:string):Promise<void>{
    const page=ctx.page,film=new Film(ctx,page,'compare')
    await page.goto('/compare/'+first+'/'+other)
    const hide=page.getByLabel('Hide identical steps')
    await hide.waitFor()
    await film.frame(1.3)
    await film.click(hide)
    await film.frame(1.2)
    await film.click(page.getByRole('button',{name:'Make a combined guide'}))
    const practice=page.getByRole('button',{name:'Practice',exact:true})
    await practice.waitFor()
    await film.frame(1.5)
    await film.click(practice)
    const prediction=page.getByLabel('What would you try?').first()
    await prediction.fill('Check the current directory and read the site configuration.')
    await film.frame(2.3)
    await film.click(page.getByRole('button',{name:'Reveal recorded approach'}).first())
    await film.frame(2)
    await film.save()
}
