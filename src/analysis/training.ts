// External
import {arch,platform} from 'node:os'
// Ours
import {all,db,digest,for_update,get,listSessions,readSession,save} from '../store'
import {now,requireThat,uuid} from '../domain/errors'
import {linked,suppressed} from '../domain/knowledge'
import {hiddenKind,plain} from '../domain/privacy'
import {attachLayer,ruleNote} from '../domain/review'
import type {Note,Outcome,Person,Session,Step} from '../../shared-types/records'
import type {Candidate,ExampleCount,Partition} from '../../shared-types/evaluation'

interface Example {group:string;source:string;note:Note;step:Step;partition:Partition}
interface Counts {documents:number;tokens:number;words:Record<string,number>}
interface Classifier {vocabulary:number;classes:Partial<Record<Outcome,Counts>>}
interface Stored extends Candidate {model:Classifier}
db.exec(`
CREATE TABLE IF NOT EXISTS candidates(id TEXT PRIMARY KEY, owner TEXT REFERENCES accounts(id) ON DELETE CASCADE,data TEXT,active INTEGER);
CREATE TABLE IF NOT EXISTS dependencies(candidate TEXT REFERENCES candidates(id) ON DELETE CASCADE,
 session TEXT REFERENCES sessions(id) ON DELETE CASCADE,PRIMARY KEY(candidate,session));
CREATE TRIGGER IF NOT EXISTS remove_candidate BEFORE DELETE ON sessions BEGIN
 DELETE FROM candidates WHERE id IN (SELECT candidate FROM dependencies WHERE session=old.id);
END;
`)
/** A withdrawn grant invalidates the stored classifier as well as future exports. */
export function withdraw_training(session:string):void{
    db.run('DELETE FROM candidates WHERE id IN (SELECT candidate FROM dependencies WHERE session=?)',[session])
}
/** Only explicitly authorized, accepted and traceable examples can enter the dataset. */
export function eligible(s:Session):boolean{
    return s.training&&s.access==='owner'&&!s.live&&['recorded-by-owner','consented','synthetic'].includes(s.consent)&&
        ['CC0-1.0','CC-BY-4.0','Apache-2.0','MIT'].includes(s.license)
}
/** Group related tasks before splitting. Synthetic work never silently counts as field evidence. */
export function partition_sessions(sessions:Session[]):Map<string,{partition:Partition;family:string}> {
    const links=new Map<string,string>()
    function find(s:string):string{
        const next=links.get(s)
        if(!next)return s
        const root=find(next)
        links.set(s,root)
        return root
    }
    function join(a:string,b:string):void{
        const x=find(a),y=find(b)
        if(x!==y)links.set(x<y?y:x,x<y?x:y)
    }
    for(const s of sessions){
        const key=s.project.trim()||s.mission.trim()||s.id
        join(s.id,'#'+key.toLowerCase())
        for(const target of s.related)join(s.id,target)
    }
    const result=new Map<string,{partition:Partition;family:string}>()
    for(const s of sessions){
        const family=digest(find(s.id)),bucket=parseInt(family.slice(0,6),16)%10
        result.set(s.id,{family:family.slice(0,12),partition:bucket<8?'train':bucket===8?'development':'held-out'})
    }
    return result
}
/** Build direct examples, with no features derived from approved outcomes or labels. */
function corpus(owner:string,simulated:boolean):{examples:Example[];rows:ExampleCount[]} {
    const sessions=listSessions(owner).filter(s=>s.access==='owner'&&!s.live).map(row=>readSession(row.id,owner,'owner'))
    const assignments=partition_sessions(sessions)
    const examples:Example[]=[],rows:ExampleCount[]=[]
    for(const s of sessions){
        if(!eligible(s)||simulated!==(s.consent==='synthetic'))continue
        const {partition,family}=assignments.get(s.id)!
        const from=examples.length
        for(const step of s.steps){
            if(suppressed(s,step))continue
            const note=linked(s,step).findLast(n=>n.status==='accepted'&&n.result!=='unknown'&&!hiddenKind(n.kind)&&!suppressed(s,n))
            if(note)examples.push({group:family,source:s.id,note,step,partition})
        }
        if(from===examples.length)continue
        rows.push({id:s.id,title:s.title,family,revision:s.revision,partition,count:examples.length-from,source:s.source})
    }
    return {examples,rows}
}
/** Record only normalized word frequencies. No shell is invoked by training or prediction. */
function features(step:Step):string[]{
    const input=plain(step.command+' '+step.output.slice(-4000)).toLowerCase()
    return [...new Set(input.match(/[\p{L}][\p{L}\p{N}_-]{1,39}/gu)??[])].slice(0,180).map(word=>'w:'+digest(word).slice(0,24))
}
/** A compact multinomial naive Bayes baseline with add-one smoothing. */
function train(rows:Example[]):Classifier {
    const model:Classifier={vocabulary:0,classes:{}}
    const vocabulary=new Set<string>()
    for(const {step,note,partition} of rows){
        if(partition!=='train')continue
        const counts:Counts=model.classes[note.result]??{tokens:0,documents:0,words:{}}
        counts.documents++
        for(const word of features(step)){
            vocabulary.add(word);counts.tokens++
            counts.words[word]=(counts.words[word]??0)+1
        }
        model.classes[note.result]=counts
    }
    model.vocabulary=vocabulary.size
    requireThat(Object.keys(model.classes).length>=2&&model.vocabulary>0,'Need accepted examples with two different known outcomes in the training split',409)
    return model
}
/** Compare class log likelihoods and mark these as proposals only. */
function predict(model:Classifier,step:Step):Outcome{
    let best=-Infinity,answer:Outcome='unknown'
    const words=features(step)
    for(const [label,c] of Object.entries(model.classes)){
        let value=Math.log(c.documents)
        for(const word of words)value+=Math.log(((c.words[word]??0)+1)/(c.tokens+model.vocabulary))
        if(value>best){best=value;answer=label as Outcome}
    }
    return answer
}
/** Training never selects a release. Return exact counts against a deterministic rule baseline. */
export function train_candidate(owner:string,name:string,simulated:boolean):Candidate{
    const {examples,rows}=corpus(owner,simulated)
    const model=train(examples)
    const scores:Candidate['scores']=[]
    for(const partition of ['train','development','held-out'] as const){
        const cases=examples.filter(e=>e.partition===partition)
        const correct=cases.filter(e=>predict(model,e.step)===e.note.result).length
        const baseline=cases.filter(e=>ruleNote(e.step,'',0).result===e.note.result).length
        scores.push({partition,correct,total:cases.length,baseline})
    }
    const item:Candidate={id:uuid(),name,created:now(),active:false,reason:'',examples:rows,
        machine:platform()+' '+arch()+' · Bun '+Bun.version,fingerprint:digest(JSON.stringify({version:1,examples})),scores}
    db.transaction(()=>{
        db.run('INSERT INTO candidates VALUES (?,?,?,0)',[item.id,owner,JSON.stringify({...item,model})])
        for(const row of rows)db.run('INSERT INTO dependencies VALUES (?,?)',[item.id,row.id])
    })()
    return item
}
/** The UI receives only metrics and provenance, never trained parameters. */
export function experiments(owner:string,simulated:boolean){
    const candidates=all<{data:string;active:number}>('SELECT data,active FROM candidates WHERE owner=? ORDER BY rowid DESC',owner).map(row=>{
        const {model,...entry}=JSON.parse(row.data) as Stored
        return {...entry,active:!!row.active}
    })
    return {candidates,rows:corpus(owner,simulated).rows}
}
/** Choose a release or roll back to a named prior candidate without overwriting either. */
export function promote(owner:string,id:string,reason:string):void{
    const row=get<{data:string}>('SELECT data FROM candidates WHERE owner=? AND id=?',owner,id)
    requireThat(row,'Candidate unavailable',404)
    const data=JSON.parse(row.data) as Stored
    for(const source of data.examples)requireThat(eligible(readSession(source.id,owner,'owner')),'Training permission was withdrawn',409)
    data.reason=reason
    db.transaction(()=>{
        db.run('UPDATE candidates SET active=0 WHERE owner=?',[owner])
        db.run('UPDATE candidates SET active=1,data=? WHERE owner=? AND id=?',[JSON.stringify(data),owner,id])
    })()
}
/** Keep human judgments and other proposals on their own tracks. */
export function apply_candidate(p:Person,id:string):void{
    const s=readSession(id,p.id,'owner')
    const row=get<{data:string}>('SELECT data FROM candidates WHERE owner=? AND active=1',p.id)
    requireThat(row,'Choose an active classifier first',409)
    const {model,name,fingerprint}=JSON.parse(row.data) as Stored
    const predictions=s.steps.filter(step=>!suppressed(s,step)).map((step,i):Note=>({
        ...ruleNote(step,'',i),origin:'model',author:name,model:name+' · '+fingerprint.slice(0,12),result:predict(model,step)
    }))
    requireThat(predictions.length&&!s.live,'No completed visible steps',409)
    const target=for_update(id,p.id,'owner')
    attachLayer(target,name,predictions,p.name)
    save(target)
}
