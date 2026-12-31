// External
import {randomInt} from 'node:crypto'
// Ours
import {get,all,db,readSession,rights} from '../store'
import {now,requireThat,uuid} from '../domain/errors'
import {plain} from '../domain/privacy'
import {suppressed} from '../domain/knowledge'
import type {Note,Person,Session} from '../../shared-types/records'
import type {Job} from '../../shared-types/models'
import type {Case,Metrics,Prediction,Trial,Verdict} from '../../shared-types/evaluation'

db.exec(`
CREATE TABLE IF NOT EXISTS trials(
 id TEXT PRIMARY KEY, session TEXT REFERENCES sessions(id) ON DELETE CASCADE,
 a TEXT REFERENCES jobs(id) ON DELETE CASCADE,b TEXT REFERENCES jobs(id) ON DELETE CASCADE,created TEXT);
CREATE TABLE IF NOT EXISTS ratings(
 trial TEXT REFERENCES trials(id) ON DELETE CASCADE,person TEXT REFERENCES accounts(id) ON DELETE CASCADE,
 moment REAL, data TEXT,PRIMARY KEY(trial,person,moment));
`)
interface Pair {id:string;session:string;a:string;b:string;created:string}

/** Withhold identifying fields and use initial proposals, independent of subsequent revisions. */
function anonymize(note?:Note):Prediction|undefined{
    if(!note)return
    const {start,end,depth,text,result,kind}=note
    return {start,end,depth,text,result,kind}
}
/** Qualify a difference against human-reviewed evidence when that evidence exists. */
function metrics(job:Job,s:Session):Metrics {
    const references=s.notes.filter(n=>n.status==='accepted'&&n.editor&&!suppressed(s,n))
    const predictions=job.preview.filter(n=>!suppressed(s,n))
    const starts=new Set(references.map(n=>n.start))
    const output=new Map(predictions.map(n=>[n.start,n]))
    const measured=references.filter(n=>n.result!=='unknown'&&output.has(n.start))
    const corrections=s.history.filter(r=>r.before?.job===job.id&&r.after&&r.before.text!==r.after.text)
    return {model:job.options.rules?'Rules':job.options.annotateModel,boundary:job.options.rules?'Rules':job.options.boundaryModel,
        seconds:job.elapsed,tokens:job.traces.reduce((sum,t)=>sum+(t.usage.total_tokens??(t.usage.prompt_tokens??0)+(t.usage.completion_tokens??0)),0),
        cost:job.estimatedCost,reference:starts.size,missed:[...starts].filter(t=>!output.has(t)).length,
        extra:[...output.keys()].filter(t=>!starts.has(t)).length,wrong:measured.filter(n=>n.result!==output.get(n.start)?.result).length,
        outcomes:measured.length,adjustments:corrections.length}
}

/** Compare by recording time so a merged span remains comparable to a split span. */
export function differences(s:Session,a:Job,b:Job):Case[]{
    const left=a.preview.filter(n=>!suppressed(s,n)).sort((x,y)=>x.start-y.start)
    const right=b.preview.filter(n=>!suppressed(s,n)).sort((x,y)=>x.start-y.start)
    const times=Array.from(new Set([...left,...right].map(n=>n.start))).sort((x,y)=>x-y)
    return times.map(at=>{
        const pick=(list:Note[])=>anonymize(list.findLast(n=>n.start<=at&&n.end>=at))
        const original=s.steps.findLast(e=>e.start<=at)
        const first=pick(left),second=pick(right)
        const example=original&&!suppressed(s,original)?[original.command,plain(original.output)].join('\n').slice(-1100):''
        return {at,example,left:first,right:second,difference:JSON.stringify(first)!==JSON.stringify(second)}
    })
}

/** Only the recording owner can choose the jobs, then invited editors can judge them. */
export function create_trial(p:Person,id:string,a:string,b:string):string{
    readSession(id,p.id,'owner')
    requireThat(a!==b,'Choose two different runs')
    for(const job of [a,b])requireThat(get("SELECT 1 FROM jobs WHERE person=? AND session=? AND id=? AND json_extract(data,'$.state')='complete'",p.id,id,job),'Choose two completed runs for the same recording')
    const key=uuid(),flip=randomInt(2)===1
    db.run('INSERT INTO trials VALUES (?,?,?,?,?)',[key,id,flip?b:a,flip?a:b,now()])
    return key
}
/** Never return underlying jobs, configuration or traces to a reviewer. */
export function trial(p:Person,id:string,reveal=false):Trial {
    const pair=get<Pair>('SELECT * FROM trials WHERE id=?',id)
    requireThat(pair,'Comparison unavailable',404)
    const s=readSession(pair.session,p.id,'editor')
    const read=(key:string):Job=>JSON.parse(get<{data:string}>('SELECT data FROM jobs WHERE id=? AND session=?',key,s.id)!.data)
    const a=read(pair.a),b=read(pair.b)
    const ratings=all<{person:string;data:string}>('SELECT person,data FROM ratings WHERE trial=?',id).map(r=>({person:r.person,vote:JSON.parse(r.data) as Verdict}))
    const votes=ratings.filter(r=>r.person===p.id).map(r=>r.vote)
    const result:Trial={id,session:s.id,created:pair.created,title:s.title,cases:differences(s,a,b),votes}
    if(!reveal)return result
    requireThat(votes.length||s.access==='owner','Rate an example before revealing results',409)
    let agree=0,compared=0
    const outcomes=new Map<number,Verdict[]>()
    for(const {vote} of ratings){
        const previous=outcomes.get(vote.at)??[]
        for(const other of previous){compared++;if(other.winner===vote.winner)agree++}
        previous.push(vote);outcomes.set(vote.at,previous)
    }
    result.results={left:metrics(a,s),right:metrics(b,s),votes:ratings.map(r=>r.vote),agree,compared}
    return result
}
/** An editor can change only their own assessment. */
export function vote(p:Person,id:string,v:Verdict):void{
    const item=trial(p,id)
    requireThat(item.cases.some(c=>c.at===v.at),'Time is absent from both runs')
    db.run('INSERT OR REPLACE INTO ratings VALUES (?,?,?,?)',[id,p.id,v.at,JSON.stringify(v)])
}
/** List only recordings for which the caller retains annotation rights. */
export function trials(p:Person):{id:string;title:string;created:string}[]{
    return all<{id:string;session:string;title:string;created:string}>("SELECT t.id,t.session,t.created,json_extract(s.summary,'$.title') title FROM trials t JOIN sessions s ON s.id=t.session ORDER BY t.rowid DESC")
        .filter(row=>['owner','editor'].includes(rights(row.session,p.id)??''))
}
