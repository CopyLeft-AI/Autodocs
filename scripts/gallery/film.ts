// External
import {join} from 'node:path'
import {strict as assert} from 'node:assert'
import {mkdirSync} from 'node:fs'
import type {Page,Locator} from 'playwright-core'
// Ours
import type {TestSite} from '../harness'

/** Capture the application at actual UI transitions. The only overlay is a visible pointer. */
export class Film{
    private frames:string[]=[]
    private folder:string
    private last=''
    constructor(private ctx:TestSite,private page:Page,private name:string){
        this.folder=join(ctx.root,'frames-'+name)
        mkdirSync(this.folder)
    }
    clip?:{x:number;y:number;width:number;height:number}
    show(page:Page):void{
        assert.deepEqual(page.viewportSize(),this.page.viewportSize())
        this.page=page
    }

    /** Keep motion short and leave finished text in view for reading. */
    async frame(seconds=.85):Promise<void>{
        if(seconds>.5)seconds=Math.max(2.6,seconds*2.15)
        this.last=String(this.frames.length).padStart(4,'0')+'.png'
        await this.page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(r))})
        await this.page.screenshot({clip:this.clip,path:join(this.folder,this.last),animations:'disabled',type:'png'})
        this.frames.push("file '"+this.last+"'\nduration "+seconds.toFixed(2))
    }
    /** Mark the real screen coordinate that will receive the click. */
    async point(target:Locator):Promise<void>{
        await target.scrollIntoViewIfNeeded()
        const box=await target.boundingBox()
        if(!box)throw new Error('Cannot show the requested control')
        const x=box.x+box.width*.52,y=box.y+box.height*.65
        await this.page.mouse.move(x,y)
        await this.page.evaluate(({x,y})=>{
            const cursor=document.getElementById('gallery-pointer')??document.createElement('span')
            cursor.id='gallery-pointer'
            cursor.style.cssText='pointer-events:none;position:fixed;z-index:999999;width:24px;height:24px;border-radius:100%;border:3px solid #fff;box-shadow:0 0 0 3px #0284c7,0 3px 15px #07598566;background:#38bdf84d;left:'+(x-12)+'px;top:'+(y-12)+'px'
            document.body.appendChild(cursor)
        },{x,y})
        await this.frame(.50)
    }
    /** Hold long enough for the resulting text to be readable. */
    async click(target:Locator):Promise<void>{
        await this.point(target)
        await target.click()
        await this.page.evaluate(()=>document.getElementById('gallery-pointer')?.remove())
    }
    /** Encode a variable-frame-rate recording with one palette and a still image for reduced motion. */
    async save():Promise<void>{
        if(!this.last)throw new Error('No frames for '+this.name)
        await Bun.write(join(this.folder,'frames.txt'),this.frames.join('\n')+"\nfile '"+this.last+"'\n")
        const dest=join(this.ctx.output,this.name+'.gif')
        const command=['ffmpeg','-hide_banner','-v','error','-threads','1','-filter_complex_threads','1','-f','concat','-safe','1','-i','frames.txt',
            '-filter_complex','[0:v]split[a][b];[a]palettegen=stats_mode=diff:max_colors=256[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
            '-fps_mode','vfr','-loop','0','-y',dest]
        const proc=Bun.spawn(command,{cwd:this.folder,stderr:'pipe'})
        const errors=await new Response(proc.stderr).text()
        if(await proc.exited)throw new Error(errors)
        await Bun.write(join(this.ctx.output,this.name+'.png'),Bun.file(join(this.folder,this.last)))
        console.log(JSON.stringify({type:'artifact',file:dest,frames:this.frames.length,bytes:Bun.file(dest).size}))
    }
}
