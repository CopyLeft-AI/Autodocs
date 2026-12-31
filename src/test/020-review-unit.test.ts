// External
import {describe,expect,it} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
// Ours
import {Capacity,EventSignal} from '../analysis/capacity'
import {Transfers} from '../parts'
import {PART_BYTES} from '../../shared-types/imports'
import {readCast} from '../domain/cast'
import {newSession,edit} from '../domain/review'
import {Scrubber} from '../domain/privacy'
import {private_ranges,visible_session} from '../domain/visibility'
import {revise} from '../domain/timeline'
import {plan,automate,patch_script} from '../domain/automation'
import {align_with} from '../../shared-types/align'
import {compare_edits,editable_note} from '../../shared-types/changes'
import {prompt} from '../analysis/prompts'
import {delay} from '../analysis/client'
import type {Model,RunOptions} from '../../shared-types/models'
import type {Step} from '../../shared-types/records'

const p={id:'reviewer',name:'Synthetic reviewer',email:'reviewer@example.test',admin:false,configure:false}
const t=(n:number,command='pwd'):Step=>({id:'s'+n,start:n,end:n+1,command,output:'example',exit:0})
/** A small synthetic timeline with independent time stamps and an exact file edit. */
function fixture(){
    const values=[{version:2,width:80,height:25},[0,'o','demo$ pwd\n'],[1,'o','/work\n'],[2,'o','demo$ echo result\n'],[3,'o','result\n'],[4,'o','demo$ ']]
    const session=newSession(p.id,readCast(values.map(v=>JSON.stringify(v)).join('\n'),new Scrubber()),{})
    session.steps=[t(0),t(2,'echo result')]
    return session
}
describe('review actions',()=>{
    it('should resume only a matching upload and reject changed, skipped or cross-account parts',()=>{
        const service=new Transfers(),chunk=Buffer.alloc(PART_BYTES,45),tail=Buffer.from('abc')
        const hashes=[chunk,tail].map(data=>createHash('sha256').update(data).digest('hex'))
        const current=service.open('owner',PART_BYTES+tail.length,hashes)
        expect(()=>service.accept('owner',current.id,1,tail)).toThrow()
        service.accept('owner',current.id,0,chunk)
        expect(service.accept('owner',current.id,0,chunk).next).toBe(1)
        expect(service.open('owner',current.size,hashes).next).toBe(1)
        expect(()=>service.accept('guest',current.id,1,tail)).toThrow()
        expect(()=>service.accept('owner',current.id,1,Buffer.from('xyz'))).toThrow()
        expect(()=>service.finish('owner',current.id)).toThrow()
        service.accept('owner',current.id,1,tail)
        expect(service.finish('owner',current.id).equals(Buffer.concat([chunk,tail]))).toBeTrue()
        expect(()=>service.finish('owner',current.id)).toThrow()
    })
    it('should preserve disjoint field edits and identify incompatible changes to one field',()=>{
        const s=fixture()
        const note=edit(s,p,{text:'Start',start:0,end:1},new Scrubber())
        const base=editable_note(note),local={...base,text:'Local'}
        expect(compare_edits(base,local,{...base,tool:'git'})).toEqual({patch:{text:'Local'},conflicts:[]})
        expect(compare_edits(base,local,{...base,text:'Other'}).conflicts).toEqual(['text'])
    })
    it('should group review decisions while preserving the original model provenance',()=>{
        const s=fixture(),mask=new Scrubber()
        const note=edit(s,p,{text:'Read directory',start:0,end:1,evidence:['s0']},mask)
        Object.assign(note,{author:'Model',model:'synthetic',origin:'model'})
        revise({s,actor:p,mask,input:{action:'decision',ids:[note.id],status:'accepted'}})
        expect(s.notes[0].model).toBe('synthetic')
        expect(s.notes[0].editor).toBe(p.name)
        expect(s.history.at(-1)?.before?.status).toBe('pending')
        expect(s.history.at(-1)?.group).toBeTruthy()
    })
    it('should prevent accidental replay and include only the commands explicitly authorized',()=>{
        const s=fixture(),mask=new Scrubber()
        const note=edit(s,p,{start:0,end:1,text:'Read path',result:'success',status:'accepted',evidence:['s0']},mask)
        expect(plan(s).lines.every(row=>!row.run)).toBeTrue()
        note.automate='s0'
        expect(automate(s,false)).toContain('DRY_RUN=')
        expect(plan(s).lines[0].run).toEqual(['pwd'])
        edit(s,p,{text:'Different instruction'},mask,note)
        expect(plan(s).lines[0].run).toBeUndefined()
    })
    it('should refuse to expose an older value when an overlapping interval is hidden',()=>{
        const s=fixture(),mask=new Scrubber()
        const n=edit(s,p,{start:2,end:3,text:'old value',evidence:['s2']},mask)
        edit(s,p,{text:'revision'},mask,n)
        edit(s,p,{kind:'secret',start:2,end:3},mask)
        expect(private_ranges(s)({start:3,end:3})).toBeTrue()
        expect(JSON.stringify(visible_session(s))).not.toContain('old value')
        expect(visible_session(s).steps[1].command).toBe('')
    })
    it('should keep both clocks and reject conflicting anchors',()=>{
        const left=[t(1),t(2,'ls'),t(3)],right=[t(4),t(9,'ls -1'),t(13)]
        const rows=align_with(left,right,[{a:'s2',b:'s9'}])
        expect(rows.length).toBe(3)
        expect(rows[1][1]?.start).toBe(9)
        expect(()=>align_with(left,right,[{a:'s2',b:'s9'},{a:'s3',b:'s4'}])).toThrow()
    })
})
describe('provider capacity and context',()=>{
    it('should wake a consumer and remove aborted requests without losing capacity',async()=>{
        const c=new Capacity(1),ctrl=new AbortController(),cancel=new AbortController()
        const release=await c.acquire(ctrl.signal)
        const pending=c.acquire(cancel.signal)
        cancel.abort()
        await expect(pending).rejects.toThrow()
        const next=c.acquire(ctrl.signal)
        release();release()
        const finish=await next
        const signal=new EventSignal()
        const ready=signal.wait(ctrl.signal)
        signal.send()
        await ready
        finish()
        expect(delay('2')).toBe(2000)
        expect(delay('abc')).toBe(0)
    })
    it('should reserve completion space and include the latest prior answer at both stages',()=>{
        const m={context:2400,output:512,thinking:256} as Model
        const options={allowThinking:true,summaryWordLimit:50} as RunOptions
        const history=['first'.repeat(2000),'recent summary']
        for(const stage of ['boundaries','annotate'] as const){
            const q=prompt(stage,m,options,history,[t(1),t(2,'long '+'λ'.repeat(3000))],true)
            expect(Buffer.byteLength(q)).toBeLessThanOrEqual(2400-512-256)
            expect(q).toContain('recent summary')
            expect(q).not.toContain('first'.repeat(80))
        }
    })
})
describe('strict portable file changes',()=>{
    it('should patch the exact fixture and stop before touching a different starting file',async()=>{
        const fixture=mkdtempSync(join(tmpdir(),'autodocs-patch-'))
        const path=join(fixture,'site.conf'),base='listen 80;\n'
        const hash=createHash('sha256').update(base).digest('hex')
        const step={...t(1),path:'site.conf',diff:'--- a/site.conf\n+++ b/site.conf\n@@ -1 +1 @@\n-listen 80;\n+listen 8080;\n'}
        const script=patch_script(step,hash)!
        expect(script).toContain('sha256sum')
        expect(patch_script({...step,path:'../outside'},hash)).toBeUndefined()
        expect(patch_script({...step,diff:step.diff+'not a change\n'},hash)).toBeUndefined()
        const apply=async()=>{
            const proc=Bun.spawn(['/bin/sh','-ec',script],{cwd:fixture,stdout:'pipe',stderr:'pipe'})
            return proc.exited
        }
        await Bun.write(path,base)
        expect(await apply()).toBe(0)
        expect(await Bun.file(path).text()).toBe('listen 8080;\n')
        await Bun.write(path,'listen 80;\nextra line\n')
        expect(await apply()).not.toBe(0)
        expect(await Bun.file(path).text()).toBe('listen 80;\nextra line\n')
    })
})
