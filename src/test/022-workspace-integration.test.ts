// External
import {describe,it,expect,afterAll,beforeAll} from 'bun:test'
// Ours
import {server,signup,client,recording,first,second,type Data,type Login} from './workspace-fixture'
import type {Guide,Answer,Session,Note,Person} from '../../shared-types/records'
import type {TimelineResult} from '../../shared-types/changes'
import {provider_cases} from './provider-cases'

describe('isolated AutoDocs workspace',()=>{
    let close:()=>void,operator:Login,member:Login,owner:ReturnType<typeof client>,viewer:ReturnType<typeof client>
    const guest=client()
    beforeAll(async()=>{
        close=await server()
        operator=await signup('operator')
        member=await signup('reviewer')
        owner=client(operator.token)
        viewer=client(member.token)
    },30000)
    afterAll(()=>close?.())
    const upload=async(cast=recording)=>'/sessions/'+(await owner.send<Data>('/sessions',{cast,separate:true,retainOriginal:true,consent:'synthetic',license:'CC0-1.0'},201)).id

    it('should separate administration, editing and inherited group access',async()=>{
        expect(operator.user.admin).toBe(true)
        expect(member.user.admin).toBe(false)
        await guest.response('/sessions','GET',undefined,401)
        await viewer.response('/admin','GET',undefined,403)
        const path=await upload()
        await viewer.response(path,'GET',undefined,404)
        await owner.send('/admin/groups',{name:'Students',admin:false,configure:true,members:[member.user.id]},200,'PUT')
        expect((await viewer.get<Person>('/me')).configure).toBe(true)
        await owner.send(path+'/groups',{team:'Students',role:'viewer'})
        expect((await viewer.get<Session>(path)).access).toBe('viewer')
        await viewer.response(path+'/cast?mode=original','GET',undefined,403)
        await viewer.response(path+'/notes','POST',{text:'Not allowed'},403)
        await owner.send(path+'/shares',{email:member.user.email,role:'editor'})
        expect((await viewer.get<Session>(path)).access).toBe('editor')
        const note=await viewer.send<Note>(path+'/notes',{text:'The operator changed directory.',start:.2,end:1},201)
        expect(note.author).toBe(member.user.name)
        await owner.send(path+'/shares',{email:member.user.email,role:'remove'})
        expect((await viewer.get<Session>(path)).access).toBe('viewer')
        await owner.response('/admin/groups/Students','DELETE')
        await viewer.response(path,'GET',undefined,404)
        expect((await viewer.get<Person>('/me')).configure).toBe(false)
        await owner.response(path,'DELETE')
        await owner.response(path,'GET',undefined,404)
    })
    it('should import without starting analysis, preview duplicates, and keep original bytes distinct',async()=>{
        const path=await upload()
        const jobs=await owner.get<Data[]>('/jobs')
        const preview=await owner.send<{id:string;duplicate:boolean;excerpt:string}>('/sessions',{cast:recording,preview:true})
        expect(preview.duplicate).toBeTrue()
        expect(preview.excerpt).toContain('dawnmarker')
        expect(await owner.get<Data[]>('/jobs')).toEqual(jobs)
        expect(await (await owner.response(path+'/cast?mode=original')).text()).toEqual(recording)
        const copy=await owner.send<Data>('/sessions',{cast:recording})
        expect(copy.id).toBe(preview.id)
        const raw=await owner.response('/ingest','POST',new Blob([recording],{type:'application/octet-stream'}))
        expect((await raw.json() as Data).id).toBe(preview.id)
        await owner.response('/sessions','POST',{cast:'{bad'},400)
    })
    it('should keep an auditable edit history and reject a stale write instead of losing a correction',async()=>{
        const path=await upload()
        const s=await owner.get<Session>(path)
        const edit=await owner.send<Note&{revision:number}>(path+'/notes',{text:'Test the service',kind:'goal',start:1,end:5,revision:s.revision},201)
        await owner.response(path+'/notes/'+edit.id,'PATCH',{text:'Stale text',revision:s.revision},409)
        const split=await owner.send<TimelineResult>(path+'/timeline',{revision:edit.revision,action:'split',id:edit.id,at:3})
        const separated=await owner.get<Session>(path)
        expect(separated.notes.map(n=>[n.start,n.end])).toEqual([[1,3],[3,5]])
        expect(separated.history.at(-1)?.group).toEqual(separated.history.at(-2)?.group)
        const joined=await owner.send<TimelineResult>(path+'/timeline',{revision:split.revision,action:'join',id:edit.id,with:split.selected})
        const resumed=await owner.send<TimelineResult>(path+'/timeline',{revision:joined.revision,action:'resume',id:edit.id,start:7,end:9})
        const result=await owner.get<Session>(path)
        expect(result.notes.map(n=>n.goal)).toEqual([edit.id,edit.id])
        await owner.send(path+'/timeline',{revision:resumed.revision,action:'challenge',id:edit.id,reason:'Which test checked the change?'})
        expect((await owner.get<Session>(path)).questions.at(-1)?.options).toHaveLength(4)
    })
    it('should omit a protected span in all public projections and withdraw a pending interview invitation',async()=>{
        const path=await upload()
        await owner.send(path+'/notes',{text:'dawnmarker',start:2,end:3},201)
        const q=await owner.send<Data>(path+'/questions',{text:'Why this value?',at:2.5,options:['A','B','C','D']})
        const ask=await owner.send<{url:string}>(path+'/questions/'+q.id+'/share',{excerpt:true})
        const link=new URL(ask.url).pathname
        await guest.response(link)
        await owner.send(path+'/notes',{text:'private',kind:'secret',start:2,end:3.9},201)
        await guest.response(link,'GET',undefined,410)
        for(const suffix of ['','/cast','/cast?mode=annotated','/export/markdown','/export/xml','/export/jsonl','/export/incident']){
            const output=await (await owner.response(path+suffix)).text()
            expect(output).not.toContain('dawnmarker')
        }
        const search=await owner.get<Answer>('/search?q=dawnmarker&session='+path.split('/').pop())
        expect(JSON.stringify(search.hits)).not.toContain('dawnmarker')
        expect(await (await owner.response(path+'/cast?mode=original')).text()).toBe(recording)
    })
    it('should resolve a single interview link with a free-form answer and no workspace grant',async()=>{
        const path=await upload(first)
        const q=(await owner.get<Session>(path)).questions[0]
        const ask=await owner.send<{url:string}>(path+'/questions/'+q.id+'/share',{excerpt:false})
        const url=new URL(ask.url).pathname
        const follow=await guest.get<{excerpt:string;options:string[]}>(url)
        expect(follow.excerpt).toBe('')
        expect(follow.options.length).toBeGreaterThan(1)
        await guest.send(url,{name:'Invited operator',answer:'I had a different goal.'})
        await guest.response(url,'GET',undefined,410)
        expect((await owner.get<Session>(path)).questions[0].answer).toBe('I had a different goal.')
    })
    it('should release only the selected lines and withdraw that link on the next source change',async()=>{
        const path=await upload(),session=await owner.get<Session>(path)
        const input={revision:session.revision,start:2,end:3,purpose:'Which value was printed?',days:1}
        const preview=await owner.send<{text:string}>(path+'/excerpts/preview',input)
        const invitation=await owner.send<{url:string}>(path+'/excerpts',input,201)
        const publicPath=new URL(invitation.url).pathname
        expect(await guest.get(publicPath)).toEqual(preview)
        expect(preview.text).toContain('dawnmarker')
        expect(JSON.stringify(preview)).not.toContain('configuration error')
        expect(JSON.stringify(preview)).not.toContain(session.id)
        await guest.send(publicPath,{text:'Please include the previous command.'})
        const grants=await owner.get<{id:string;request:string}[]>(path+'/excerpts')
        expect(grants[0].request).toContain('previous command')
        await owner.send(path+'/notes',{text:'Protect',start:2,end:3,kind:'secret'},201)
        await guest.response(publicPath,'GET',undefined,409)
        await owner.response(path+'/excerpts/'+grants[0].id,'DELETE')
        await guest.response(publicPath,'GET',undefined,410)
    })
    it('should give a temporary spectator read and mark access with exactly-once packet delivery',async()=>{
        const invite=await owner.send<{id:string;url:string}>('/live',{title:'Terminal',header:{version:2,width:80,height:20}},201)
        const room='/live/'+invite.id,link=new URL(invite.url).pathname
        const packet={seq:0,frames:[[0.5,'o','hello\n']]}
        await owner.send(room,packet)
        await owner.send(room,packet)
        await owner.response(room,'POST',{seq:0,frames:[]},409)
        expect((await guest.get<{frames:unknown[]}>(link)).frames).toHaveLength(1)
        await guest.send(link+'/messages',{name:'Viewer',at:.5,text:'Mark: output'})
        await owner.send(room+'/link',{revoke:true})
        await guest.response(link,'GET',undefined,410)
        await owner.send(room,{seq:1,frames:[],done:true})
        expect((await owner.get<Session>('/sessions/'+invite.id)).live).toBeFalse()
        expect(await owner.get<unknown[]>(room+'/messages')).toHaveLength(1)
    })
    it('should cite a successful repeat and separate document versions by account',async()=>{
        const path=await upload(first)
        const result=await owner.get<Answer>('/search?q='+encodeURIComponent('invalid parameter "root"')+'&session='+path.split('/').pop())
        expect(result.hits.some(h=>h.url.includes('?at='))).toBeTrue()
        await viewer.response('/search?q=nginx&session='+path.split('/').pop(),'GET',undefined,404)
        const doc={path:'nginx/repair.md',body:'# Port\nCheck the semicolon before root.'}
        const d=await owner.send<Data>('/documents',doc,201)
        const next=await owner.send<Data&{revision:number}>('/documents',{...doc,body:doc.body+' Test again.'},201)
        expect(next.revision).toBe(2)
        expect((await owner.get<{body:string}>('/documents/'+d.id)).body).toBe(doc.body)
        await viewer.response('/documents/'+d.id,'GET',undefined,404)
        const rpc={jsonrpc:'2.0',id:42,method:'tools/call',params:{name:'search_documents',arguments:{query:'semicolon'}}}
        const response=await owner.send<{id:number;result:unknown}>('/mcp',rpc)
        expect(response.id).toBe(42)
        expect(JSON.stringify(response.result)).toContain('semicolon')
        expect(JSON.stringify(await viewer.send('/mcp',rpc))).not.toContain('Test again')
        await owner.response('/mcp','POST',{jsonrpc:'2.0',method:'notifications/initialized'},202)
    })
    it('should freeze the released edition, isolate reader evidence and retain an attributed attempt',async()=>{
        const [session,other]=[(await upload(first)).split('/').pop(),(await upload(second)).split('/').pop()]
        const g=await owner.send<Guide>('/guides',{session,other},201)
        const path='/guides/'+g.id
        expect(g.instructions.length).toBeGreaterThan(0)
        expect((await owner.response(path+'/offline')).headers.get('content-type')).toContain('html')
        const released=await owner.send<Guide>(path+'/publish',{revision:g.revision})
        const link=await owner.send<{url:string}>(path+'/link',{revision:g.revision})
        const shared=new URL(link.url).pathname
        const edition=await guest.get<Guide>(shared)
        expect(edition.title).toBe(g.title)
        expect(edition.instructions.flatMap(i=>i.sources)).toHaveLength(0)
        await guest.send(shared+'/attempts',{step:0,revision:g.revision,note:'Version mismatch',environment:'Synthetic Linux',verdict:'fail'})
        const saved=await owner.send<Guide>(path,{...released,title:'Subsequent draft'},200,'PUT')
        expect(saved.attempts.at(-1)?.verdict).toBe('fail')
        expect((await guest.get<Guide>(shared)).title).toBe(g.title)
        await owner.send(path+'/link',{revision:g.revision,revoke:true})
        await guest.response(shared,'GET',undefined,410)
    })
    it('should serve interactive docs and expose the implemented write operations',async()=>{
        const spec=await guest.get<{paths:Record<string,unknown>}>('/openapi.json')
        for(const name of ['/sessions/{id}/analysis','/mcp','/join/{key}','/sessions/{id}/timeline','/guides/{id}/publish'])expect(spec.paths[name]).toBeDefined()
        expect(await (await guest.response('/docs')).text()).toContain('SwaggerUIBundle')
    })
    it('should preserve a serial answer history inside each overlapping scan',async()=>{
        await provider_cases({owner,operator,viewer})
    },60000)
    it('should grant and revoke an independent sign-in for a terminal',async()=>{
        const grant=await owner.send<{token:string}>('/devices',{label:'Demo workstation',days:1},201)
        const terminal=client(grant.token)
        expect((await terminal.get<Person>('/me')).id).toBe(operator.user.id)
        await terminal.response('/devices','POST',{label:'Another',days:1},403)
        const devices=await owner.get<Data[]>('/devices')
        expect(devices.length).toBe(1)
        expect(JSON.stringify(devices)).not.toContain(grant.token)
        await owner.response('/devices/'+devices[0].id,'DELETE')
        await terminal.response('/me','GET',undefined,401)
        expect((await owner.get<Person>('/me')).id).toBe(operator.user.id)
    })
    it('should invalidate a bearer token after logout',async()=>{
        await viewer.send('/logout',{})
        await viewer.response('/me','GET',undefined,401)
    })
    it('should keep provider credentials write-only and reject implicit reuse after an issuer change',async()=>{
        const {provider,provider_settings}=await import('../auth/providers')
        const {local_account}=await import('../auth/signin')
        const input={id:'custom',name:'Synthetic directory',clientId:'example-client',issuer:'https://example.test',domains:['example.test']}
        const key='synthetic-provider-only'
        const data=await owner.send('/admin/providers',{...input,secret:key},200,'PUT')
        expect(JSON.stringify(data)).not.toContain(key)
        expect(JSON.stringify(await guest.get('/providers'))).not.toContain(key)
        expect(provider('custom').secret).toBe(key)
        await owner.response('/admin/providers','PUT',{...input,issuer:'https://changed.example.test'},400)
        const policy=provider_settings().providers.find(p=>p.id==='custom')!
        const someone={subject:'subject-1',email:'student@example.test',name:'Student',verified:true}
        expect(()=>local_account(policy,{...someone,verified:false})).toThrow()
        expect(()=>local_account(policy,{...someone,email:'student@other.test'})).toThrow()
        expect(local_account(policy,someone)).toBe(local_account(policy,someone))
        expect(()=>local_account({...policy,linkExisting:true},{...someone,subject:'new',email:operator.user.email})).toThrow()
    })
})
