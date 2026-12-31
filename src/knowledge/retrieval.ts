// External
import {z} from 'zod'
// Ours
import type {Answer,Hit,Guide,Session} from '../../shared-types/records'
import type {Filters,Ranked} from '../../shared-types/search'
import {all,get,rights,guides,readSession} from '../store'
import {stale_steps} from '../domain/guides'
import {score,results} from '../domain/knowledge'
import {requireThat} from '../domain/errors'
import {answer_from_sources,nearby} from './semantic'

export const filters=z.object({
    q:z.string().max(2500), mode:z.enum(['search','ask','hint']), session:z.string().max(128), kind:z.string().max(60),
    project:z.string().max(512),source:z.string().max(512),path:z.string().max(1024),format:z.string().max(32),
    tool:z.string().max(200),tag:z.string().max(256),since:z.string().max(80),until:z.string().max(80),
    at:z.coerce.number().nonnegative(),end:z.coerce.number().nonnegative(),semantic:z.union([z.boolean(),z.enum(['true','false']).transform(v=>v==='true')]),
    limit:z.coerce.number().int().min(1).max(100)
}).partial()

interface Row {rowid:number;source_id:string;title:string;excerpt:string;kind:string;meta:string}

/** Filter at the database boundary, before ranking or sending anything to a model. */
function candidates(user:string,f:Filters,match:string):Ranked[] {
    const conditions=[
        `(EXISTS(SELECT 1 FROM sessions s WHERE s.id=p.source_id AND (s.owner=? OR
        EXISTS(SELECT 1 FROM effective_shares sh WHERE sh.session=s.id AND sh.person=?))) OR
        EXISTS(SELECT 1 FROM documents d WHERE d.id=p.source_id AND d.owner=?))`
    ]
    const args:(number|string)[]=[user,user,user]
    if(match){conditions.push('passages MATCH ?');args.push(match)}
    if(f.session){conditions.push('source_id=? AND kind<>\'document\'');args.push(f.session)}
    if(f.kind||f.mode==='hint'){conditions.push('kind=?');args.push(f.mode==='hint'?'repair':f.kind!)}
    for(const key of ['project','tool','source'] as const)if(f[key]){
        conditions.push("lower(json_extract(meta,'$."+key+"'))=lower(?)")
        args.push(f[key]!)
    }
    if(f.tag){conditions.push("EXISTS(SELECT 1 FROM json_each(json_extract(p.meta,'$.tags')) t WHERE lower(t.value)=lower(?))");args.push(f.tag)}
    if(f.path){conditions.push("instr(lower(json_extract(meta,'$.path')),lower(?))=1");args.push(f.path)}
    if(f.format){conditions.push("substr(lower(json_extract(meta,'$.path')),-length(?))=?");const ext='.'+f.format.toLowerCase().replace(/^\./,'');args.push(ext,ext)}
    if(f.since){conditions.push("json_extract(meta,'$.created')>=?");args.push(f.since)}
    if(f.until){conditions.push("json_extract(meta,'$.created')<=?");args.push(f.until.length===10?f.until+'T23:59:59.999Z':f.until)}
    if(f.at!==undefined){conditions.push("json_extract(meta,'$.at')>=?");args.push(f.at)}
    if(f.end!==undefined){conditions.push("json_extract(meta,'$.at')<=?");args.push(f.end)}
    const ordering=match?'bm25(passages,1.2,3.8,0.6)':'p.rowid DESC'
    const rows=all<Row>('SELECT p.rowid,p.source_id,p.title,p.excerpt,p.kind,p.meta FROM passages p WHERE '+conditions.join(' AND ')+' ORDER BY '+ordering+' LIMIT 600',...args)
    return rows.map(r=>{
        const meta:Hit=JSON.parse(r.meta)
        return {...meta,title:r.title,text:r.excerpt,kind:r.kind,indexId:r.source_id,row:r.rowid,weight:meta.score}
    })
}

/** Trim long terminal output around the actual hit, preserving its source link. */
function excerpt(h:Ranked,q:string):Hit {
    const {indexId,row,weight,...entry}=h
    const at=Math.max(0,entry.text.toLowerCase().indexOf(q.toLowerCase())-120)
    entry.text=(at?'…':'')+entry.text.slice(at,at+1100)
    return entry
}

/** A guide is searchable only by its author and only while its cited material is current. */
function current_guide(user:string,g:Guide):boolean{
    const sources=new Map<string,Session>()
    return !stale_steps(g,id=>{
        if(!sources.has(id)&&rights(id,user)==='owner')sources.set(id,readSession(id,user,'owner'))
        return sources.get(id)
    }).size
}
/** Apply source limits before reading authored prose. Negative row numbers distinguish unindexed guides. */
function guide_hits(user:string,filters:Filters):Ranked[]{
    if(filters.mode==='hint'||filters.kind&&filters.kind!=='guide'||filters.source&&filters.source!=='guide'||
        filters.session||filters.tag||filters.tool||filters.path||filters.format||filters.project||filters.at!==undefined||filters.end!==undefined)return []
    const hits:Ranked[]=[]
    for(const g of guides(user)){
        const day=g.at.slice(0,10)
        if(filters.since&&day<filters.since||filters.until&&day>filters.until||!current_guide(user,g))continue
        for(const [index,i] of g.instructions.entries()){
            const text=[i.title,i.command,i.reason,i.detail,i.expected].filter(Boolean).join('\n')
            const relevance=score(filters.q??'',g.title+' '+text)
            if(!relevance)continue
            hits.push({sessionId:'',indexId:g.id,row:-hits.length-1,score:relevance,weight:1.15,
                title:g.title,at:0,version:g.revision,kind:'guide',source:'guide',created:g.at,heading:i.title,
                text:text.slice(0,12000),url:'/guides/'+g.id+'?instruction='+index})
            if(hits.length>=100)return hits
        }
    }
    return hits
}
/** Reject results if a share expired, a record changed or an owner removed a file during inference. */
function current(user:string,h:Ranked):boolean {
    if(h.kind==='guide'){
        const row=get<{data:string}>('SELECT data FROM guides WHERE owner=? AND id=?',user,h.indexId)
        if(!row)return false
        const g:Guide=JSON.parse(row.data)
        return g.revision===h.version&&current_guide(user,g)
    }
    return h.sessionId?!!rights(h.sessionId,user)&&get<{revision:number}>('SELECT revision FROM sessions WHERE id=?',h.sessionId)?.revision===h.version:
        !!get('SELECT 1 FROM documents WHERE owner=? AND id=?',user,h.indexId)
}

/** Combine exact and BM25 matches with optional local embedding rank. */
export async function retrieve(user:string,f:Filters):Promise<Answer> {
    const q=(f.q??'').trim(),mode=f.mode??'search'
    if(mode==='hint'&&!q)return {hits:[],answer:''}
    const tokens=[...new Set(q.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[])].slice(0,32)
    const match=tokens.map(t=>'"'+t+'"*').join(' OR ')
    const lexical=[...candidates(user,f,match),...guide_hits(user,f)]
    const ranked=new Map<number,Ranked>()
    for(const [i,h] of lexical.entries()){
        const relevance=score(q,h.title+' '+h.text)
        if(mode==='hint'){
            const evidence=h.text.split('\n').slice(0,2).join(' ')
            const exact=evidence.toLowerCase().includes(q.toLowerCase())
            if(!exact&&(tokens.length<2||score(q,evidence)<7))continue
        }
        h.score=(1/(60+i)+relevance/1200)*h.weight
        ranked.set(h.row,h)
    }
    let unavailable=''
    if(f.semantic&&mode!=='hint'&&q){
        try{
            const pool=new Map([...lexical,...candidates(user,f,'')].map(h=>[h.row,h]))
            const related=await nearby(q,[...pool.values()].slice(0,240))
            for(const [i,h] of related.entries()){
                h.score=(ranked.get(h.row)?.score??0)+1/(60+i)
                ranked.set(h.row,h)
            }
        }catch{unavailable='Local similarity search is unavailable. Showing text matches.'}
    }
    const selected=[...ranked.values()].sort((a,b)=>b.score-a.score).slice(0,mode==='hint'?1:(f.limit??60))
    const result=results(selected.map(h=>excerpt(h,q)),mode)
    result.source='excerpt'
    if(mode==='ask'&&q&&result.hits.length){
        try{
            const text=await answer_from_sources(q,result.hits.slice(0,5))
            if(text){result.answer=text;result.source='local model'}
        }catch{unavailable='Could not obtain a cited local answer. Showing the original excerpts.'}
    }
    requireThat(selected.every(h=>current(user,h)),'Sources changed during search. Try again.',409)
    if(unavailable)result.unavailable=unavailable
    return result
}
