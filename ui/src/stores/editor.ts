import {ref,computed,reactive,toRefs} from 'vue'
import {api} from '../services/api'
import {useWorkspace} from './workspace'
import {notify} from '../services/status'
import {position,remember,discard,drafts,type Draft,type Layout} from '../services/drafts'
import type {Note,Step,Session} from '../../../shared-types/records'
import type {Job} from '../../../shared-types/models'
interface Change {before?:Note;after?:Note}
/** Editor instances never share their clock, selection, partial results or undo stack. */
export function useSession(id:string){
    const ws=useWorkspace(),user=ws.user!.id
    const s=ref<Session>(),note=ref<Note>(),job=ref<Job>(),activeLayer=ref(''),recovered=ref<Draft>()
    const layout=reactive<Layout>({left:'Steps',right:'Review',evidence:'Terminal',vertical:false,mobile:'Replay',speed:1,skip:true,loop:false,focus:false})
    const {speed,loop,skip}=toRefs(layout)
    const zoom=ref(1),playing=ref(false),a=ref(0),b=ref(0),at=ref(0),editKey=ref(0)
    const undo=ref<Change[]>([]),redo=ref<Change[]>([])
    const editable=computed(()=>!!s.value&&s.value.access!=='viewer')
    const step=computed(()=>s.value?.steps.findLast(e=>e.start<=at.value))
    const nearby=computed(()=>s.value?.notes.filter(n=>n.start<=at.value&&n.end>=at.value)??[])
    let animation=0,previous=0,jobTimer=0,disposed=false,saver=0,frameCursor=0
    function seek(value:number){
        if(!s.value||!Number.isFinite(value))return
        at.value=Math.max(0,Math.min(value,s.value.duration))
        let low=0,high=s.value.recording.frames.length
        while(low<high){
            const mid=(low+high)>>>1
            if(s.value.recording.frames[mid][0]<=at.value)low=mid+1
            else high=mid
        }
        frameCursor=low
    }
    function range(x:number,y:number){a.value=Math.min(x,y);b.value=Math.max(x,y)}
    function mark(key:'a'|'b'){
        if(key==='a'){a.value=at.value;b.value=Math.max(at.value,b.value)}
        else{b.value=at.value;a.value=Math.min(at.value,a.value)}
    }
    function select(item:Note|Step){
        playing.value=false;cancelAnimationFrame(animation)
        seek(item.start);range(item.start,item.end)
        note.value='layer' in item?item:undefined
        if(note.value)activeLayer.value=note.value.layer
        editKey.value++
    }
    function tick(time:number){
        if(!s.value||!playing.value||disposed)return
        const elapsed=Math.min(250,time-previous)/1000*speed.value
        previous=time
        const frames=s.value.recording.frames
        while(frameCursor<frames.length&&frames[frameCursor][0]<=at.value)frameCursor++
        const next=frames[frameCursor]?.[0]
        const limit=s.value.recording.idleTimeLimit??2
        if(skip.value&&next!==undefined&&next-at.value>limit)at.value=next-limit
        at.value+=elapsed
        if(loop.value&&a.value<b.value&&at.value>=b.value)seek(a.value)
        else if(at.value>=s.value.duration){at.value=s.value.duration;playing.value=false;return}
        animation=requestAnimationFrame(tick)
    }
    function toggle(){
        cancelAnimationFrame(animation)
        playing.value=!playing.value
        if(!playing.value)return
        if(loop.value&&a.value<b.value&&(at.value<a.value||at.value>=b.value))seek(a.value)
        else if(at.value>=s.value!.duration)seek(0)
        previous=performance.now();animation=requestAnimationFrame(tick)
    }
    async function reload(reset=false){
        const fresh=await api.open(id)
        if(disposed||s.value&&fresh.revision<s.value.revision)return
        s.value=fresh
        if(reset){note.value=fresh.notes.find(n=>n.id===note.value?.id);editKey.value++}
    }
    async function open(atTime:number){
        await reload()
        if(!s.value||disposed)return
        const last=await position(user,id).catch(()=>undefined)
        if(disposed)return
        activeLayer.value=s.value.layers.find(l=>l.id===last?.layer)?.id??s.value.layers[0].id
        zoom.value=last?.zoom??1
        seek(Number.isFinite(atTime)?atTime:last?.at??0)
        range(step.value?.start??at.value,step.value?.end??s.value.duration)
        if(!Number.isFinite(atTime)&&last){
            if(last.layout)Object.assign(layout,last.layout)
            if(last.a!==undefined&&last.b!==undefined)range(Math.min(last.a,s.value.duration),Math.min(last.b,s.value.duration))
            note.value=s.value.notes.find(n=>n.id===last.selected)
        }
        if(editable.value)recovered.value=(await drafts(user,id).catch(()=>[]))[0]
        const running=ws.active.find(j=>j.session===id)
        if(running)started(running.id)
        saver=window.setInterval(()=>void rememberPosition().catch(notify),10000)
    }
    const rememberPosition=()=>s.value?remember({user,session:id,at:at.value,zoom:zoom.value,layer:activeLayer.value,selected:note.value?.id,a:a.value,b:b.value,layout}):Promise.resolve('')
    async function forget(){if(recovered.value)await discard(recovered.value.key);recovered.value=(await drafts(user,id).catch(()=>[]))[0]}
    function started(jobId:string){
        window.clearTimeout(jobTimer)
        async function poll(){
            if(disposed)return
            try{
                const data=await api.job(jobId)
                if(disposed)return
                if(['complete','failed','cancelled'].includes(data.state)){
                    job.value=undefined;await reload()
                    if(data.state==='failed')notify(new Error(data.error))
                    else notify(data.state==='complete'?'Analysis saved as a new timeline':'Analysis cancelled')
                    return
                }
                job.value=data
                jobTimer=window.setTimeout(poll,900)
            }catch(e){notify(e)}
        }
        void poll()
    }
    async function persist(value:Note,before?:Note){
        const selected=note.value,previousKey=editKey.value
        undo.value.push({after:{...value},before:before?{...before}:undefined});redo.value=[]
        if(undo.value.length>200)undo.value.shift()
        await reload()
        if(selected!==note.value||editKey.value!==previousKey)return
        note.value=s.value?.notes.find(n=>n.id===value.id)
        if(!before)editKey.value++
    }
    async function remove(n:Note){
        if(!confirm('Remove this annotation? Its revision history will remain.'))return
        await api.removeNote(s.value!,n);undo.value.push({before:{...n}});redo.value=[];note.value=undefined
        await reload()
    }
    async function revert(forward:boolean){
        const source=forward?redo:undo,target=forward?undo:redo
        const change=source.value.at(-1)
        if(!change||!s.value)return
        const want=forward?change.after:change.before
        const other=forward?change.before:change.after
        if(!want&&other)await api.removeNote(s.value,other)
        if(want){
            const saved=await api.note(s.value,{...want,id:other?.id})
            if(want.id!==saved.id){
                for(const entry of [...undo.value,...redo.value])for(const field of ['after','before'] as const)if(entry[field]?.id===want.id)entry[field]={...entry[field]!,id:saved.id}
            }
        }
        source.value.pop();target.value.push(change);note.value=undefined;await reload()
    }
    function stop(){disposed=true;window.clearTimeout(jobTimer);window.clearInterval(saver);cancelAnimationFrame(animation)}
    return {...toRefs(layout),s,at,a,b,playing,zoom,step,job,note,nearby,editable,activeLayer,recovered,undo,redo,seek,toggle,mark,range,select,open,reload,started,rememberPosition,stop,forget,persist,revert,remove,editKey}
}
