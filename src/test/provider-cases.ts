// External
import {expect} from 'bun:test'
// Ours
import {simulator} from './provider'
import {client,first,second,type Data,type Login} from './workspace-fixture'
import type {Job,Settings} from '../../shared-types/models'

type Account=ReturnType<typeof client>
/** The stage labels, request order and previous outputs are checked independently. */
export async function provider_cases({owner,operator,viewer}:{owner:Account;operator:Login;viewer:Account}):Promise<void>{
    const provider=await simulator()
    const {wait_for_job}=await import('../analysis/jobs')
    const wait=(id:string)=>wait_for_job(id,operator.user,AbortSignal.timeout(40000))
    const defaults=await owner.get<Settings>('/settings')
    const cfg=structuredClone(defaults)
    cfg.keepTraces=true;cfg.localRequests=3;cfg.maxRetries=0;cfg.concurrency=3
    Object.assign(cfg.boundaries,{provider:'llamacpp',model:'boundary',url:provider.url,local:true,raw:true})
    Object.assign(cfg.annotate,{provider:'llamacpp',model:'description',url:provider.url,local:true,outputPrice:5,inputPrice:1})
    const profile=crypto.randomUUID()
    cfg.profiles=[{id:profile,name:'Second endpoint',stage:'annotate',model:{...cfg.annotate,model:'other',key:'synthetic-example-key'}}]
    const upload=async(cast:string)=>'/sessions/'+(await owner.send<Data>('/sessions',{cast,separate:true},201)).id
    const start=async(path:string)=>owner.send<Data>(path+'/analysis',{allowThinking:true,annotateProfile:profile},202)
    try{
        expect(JSON.stringify(await owner.send<Settings>('/settings',cfg,200,'PUT'))).not.toContain('synthetic-example-key')
        const public_settings=await viewer.get<Settings>('/settings')
        expect(public_settings.boundaries.url).toBe('')
        expect(public_settings.profiles?.[0].model.url).toBe('')
        const site=await upload(first),repeat=await upload(second)
        const [one,two]=await Promise.all([start(site),start(repeat)])
        const [j,k]=await Promise.all([wait(one.id),wait(two.id)])
        expect(j.state).toBe('complete')
        expect(k.state).toBe('complete')
        expect(provider.peak()).toBeGreaterThan(1)
        expect(provider.peak()).toBeLessThanOrEqual(3)
        expect(JSON.stringify(j.config)).not.toContain('synthetic-example-key')
        for(const job of [j,k]){
            expect(job.written).toBe(job.total)
            const scans=job.traces.filter(t=>t.stage==='boundaries')
            const output=job.traces.filter(t=>t.stage==='annotate')
            expect(scans[1].prompt).toContain('0 NEW')
            expect(output[1].prompt).toContain('Review event 0')
            expect(output[0].reasoning).toContain('Synthetic')
            expect(job.preview[0].model).toBe('other')
            expect(job.preview[0].boundaryModel).toBe('boundary')
            expect(job.estimatedCost).toBeGreaterThan(0)
            expect(job.traces.indexOf(output[0])).toBeLessThan(job.traces.indexOf(scans.at(-1)!))
        }
        await owner.send('/jobs/'+j.id+'/forget',{})
        const cleared=await owner.get<Job>('/jobs/'+j.id)
        expect(cleared.traces.every(t=>!t.prompt&&!t.reasoning&&!t.answer)).toBeTrue()
        const paused=provider.pauseNext()
        const next=await start(site)
        await paused.reached
        await owner.send('/jobs/'+next.id+'/pause',{})
        paused.resume()
        expect((await wait(next.id)).state).toBe('paused')
        const path='/jobs/'+next.id
        const hold=provider.pauseNext()
        await owner.send(path+'/resume',{})
        await hold.reached
        await owner.send(path+'/cancel',{})
        hold.resume()
        expect((await wait(next.id)).state).toBe('cancelled')
        provider.failNext()
        await owner.send(path+'/restart',{})
        const restarted=await wait(next.id)
        expect(restarted.state).toBe('complete')
        expect(restarted.traces.some(t=>t.attempt===2)).toBeTrue()
        expect(restarted.preview.length).toBe(restarted.written)
        const hosted=structuredClone(cfg)
        hosted.boundaries.local=false
        await owner.send('/settings',hosted,200,'PUT')
        await owner.response(site+'/analysis','POST',{},403)
        const local=await owner.send<Data>(site+'/analysis',{rules:true},202)
        expect((await wait(local.id)).state).toBe('complete')
        await owner.send('/settings',defaults,200,'PUT')
        const legacy=await owner.send<{content:string[]}>('/legacy',{title:'Original synchronous route',content:first,rules:true})
        expect(legacy.content.length).toBeGreaterThan(0)
    }finally{
        provider.stop()
        await owner.send('/settings',defaults,200,'PUT')
    }
}
