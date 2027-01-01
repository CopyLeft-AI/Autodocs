import type {Summary,Session,Note,Person,Answer,Room,Guide,Question,Layer,LiveInvitation} from '../../../shared-types/records'
import type {Settings,Job,RunOptions,Diagnostics} from '../../../shared-types/models'
import type {TimelineAction,TimelineResult} from '../../../shared-types/changes'
import type {DirectorySettings,IdentityPolicy} from '../../../shared-types/providers'
import type {AudioInfo,Pointer,Invitation,Followup,ExcerptGrant,ExcerptData} from '../../../shared-types/collaboration'
import type {Edition} from '../../../shared-types/records'
import type {Removal,UploadParts,ImportOptions,ImportResult} from '../../../shared-types/imports'
import type {Trial,Verdict,Candidate,ExampleCount} from '../../../shared-types/evaluation'
import type {DocumentInfo,DocumentVersion,Change} from '../../../shared-types/search'
export class ServiceError extends Error{constructor(public status:number,message:string){super(message)}}
interface Login {user:Person;token:string}
export interface Share {id:string;email:string;role:string;until:number;name:string}
export interface Team {name:string;admin:boolean;configure:boolean;members:string[];remote:string}
export interface Directory {users:Person[];teams:Team[];ldap:boolean}
export type Document=DocumentVersion
/** Retry transient reads once. Writes are never blindly replayed. */
async function call<T>(path:string,method='GET',data?:unknown,retry=true):Promise<T>{
    try{
        const res=await fetch('/api'+path,{method,signal:AbortSignal.timeout(path==='/settings/try'?730000:path==='/settings/ssh'?310000:60000),
            headers:data instanceof Blob?{'Content-Type':data.type}:data?{'Content-Type':'application/json'}:{},
            body:data instanceof Blob?data:data?JSON.stringify(data):undefined})
        if(!res.ok){
            const detail=await res.json().catch(()=>({error:res.statusText}))
            throw new ServiceError(res.status,detail.error||'Request failed')
        }
        return await res.json() as T
    }catch(e){
        if(retry&&method==='GET'&&(!(e instanceof ServiceError)||e.status>=500)){
            await new Promise(resolve=>setTimeout(resolve,450))
            return call<T>(path,method,data,false)
        }
        throw e
    }
}
const url=(id:string)=>'/sessions/'+encodeURIComponent(id)
export const api={
    gameAnswers:(id:string)=>call<{answered:import('../../../shared-types/game').Answered[]}>('/game/'+id),
    answerGame:(id:string,input:Record<string,unknown>)=>call<{points:number;score:import('../../../shared-types/game').GameScore}>('/game/'+id,'POST',input),
    game:()=>call<{score:import('../../../shared-types/game').GameScore;sessions:import('../../../shared-types/game').GameSession[]}>('/game'),
    me:()=>call<Person>('/me'),
    devices:()=>call<{label:string;id:string;expires:number}[]>('/devices'),
    device:(label:string,days:number)=>call<{token:string;expires:number}>('/devices','POST',{label,days}),
    revoke_device:(id:string)=>call('/devices/'+id,'DELETE'),
    profile:(patch:object)=>call<Person>('/me','PATCH',patch),
    auth:(signup:boolean,data:object)=>call<Login>(signup?'/signup':'/login','POST',data),
    providers:()=>call<{id:string;name:string}[]>('/providers'),
    diagnostics:()=>call<Diagnostics>('/diagnostics'),
    providers_admin:()=>call<DirectorySettings>('/admin/providers'),
    provider_save:(input:IdentityPolicy)=>call<DirectorySettings>('/admin/providers','PUT',input),
    logout:()=>call('/logout','POST'), list:()=>call<Summary[]>('/sessions'),
    open:(id:string)=>call<Session>(url(id)),
    upload_start:(size:number,hashes:string[])=>call<UploadParts>('/uploads','POST',{size,hashes}),
    upload_part:(id:string,index:number,blob:Blob)=>call<UploadParts>('/uploads/'+id+'/'+index,'PUT',blob),
    upload_finish:(id:string,options:ImportOptions)=>call<ImportResult>('/uploads/'+id+'/complete','POST',options),
    add:(input:object)=>call<Summary&{duplicate?:boolean}>('/sessions','POST',input),
    update:(s:Session,v:Partial<Session>)=>call<Session>(url(s.id),'PATCH',{...v,revision:s.revision}),
    remove:(id:string)=>call(url(id),'DELETE'),
    removal:(id:string)=>call<Removal>(url(id)+'/removal'),
    note:(s:Session,n:Partial<Note>)=>call<Note&{revision:number}>(url(s.id)+'/notes'+(n.id?'/'+n.id:''),n.id?'PATCH':'POST',{...n,revision:s.revision}),
    removeNote:(s:Session,n:Note)=>call(url(s.id)+'/notes/'+n.id,'DELETE',{revision:s.revision}),
    revise:(s:Session,value:TimelineAction)=>call<TimelineResult>(url(s.id)+'/timeline','POST',{revision:s.revision,...value}),
    automation:(s:Session,value:{note:string;event:string;preimage?:string})=>call<{revision:number}>(url(s.id)+'/automation','POST',{revision:s.revision,...value}),
    preview:(s:Session,format:string)=>call<{content:string}>(url(s.id)+'/preview/'+format),
    layer:(s:Session,v:Partial<Layer>&{position?:number})=>call<Layer>(url(s.id)+'/layers','POST',{...v,revision:s.revision}),
    ask:(s:Session,v:Partial<Question>)=>call<Question>(url(s.id)+'/questions'+(v.id?'/'+v.id:''),v.id?'PATCH':'POST',{...v,revision:s.revision}),
    contribution:(s:Session)=>call<{issues:string[]}>(url(s.id)+'/contribution'),
    invite:(s:Session,id:string,excerpt:boolean,revoke=false)=>call<Invitation>(url(s.id)+'/questions/'+id+'/share','POST',{excerpt,revoke}),
    followup:(code:string)=>call<Followup>('/answer/'+code),
    reply:(code:string,name:string,answer:string)=>call('/answer/'+code,'POST',{name,answer}),
    pointer:(s:Session)=>call<Pointer|null>(url(s.id)+'/pointer'),
    point:(s:Session,at:number,play:boolean,note:string)=>call<Pointer>(url(s.id)+'/pointer','POST',{at,play,note}),
    audio:(s:Session)=>call<AudioInfo[]>(url(s.id)+'/audio'),
    transcribe:(s:Session,id:string)=>call<{caption:string}>(url(s.id)+'/audio/'+id+'/transcribe','POST',{}),
    uploadAudio:(s:Session,v:Blob)=>call<{id:string}>(url(s.id)+'/audio','POST',v),
    caption:(s:Session,clip:AudioInfo)=>call(url(s.id)+'/audio/'+clip.id,'PATCH',clip),
    deleteAudio:(s:Session,id:string)=>call(url(s.id)+'/audio/'+id,'DELETE'),
    shares:(s:Session)=>call<Share[]>(url(s.id)+'/shares'),
    excerpts:(s:Session)=>call<ExcerptGrant[]>(url(s.id)+'/excerpts'),
    previewExcerpt:(s:Session,v:object)=>call<ExcerptData>(url(s.id)+'/excerpts/preview','POST',v),
    shareExcerpt:(s:Session,v:object)=>call<Invitation>(url(s.id)+'/excerpts','POST',v),
    revokeExcerpt:(s:Session,id:string)=>call(url(s.id)+'/excerpts/'+id,'DELETE'),
    readExcerpt:(code:string)=>call<ExcerptData>('/excerpt/'+code),
    requestExcerpt:(code:string,text:string)=>call('/excerpt/'+code,'POST',{text}),
    accessGroups:(s:Session)=>call<{available:string[];granted:{team:string;role:string;until:number}[]}>(url(s.id)+'/groups'),
    groupShare:(s:Session,team:string,role:string,days=0)=>call(url(s.id)+'/groups','POST',{team,role,days}),
    share:(s:Session,email:string,role:string,days=0)=>call(url(s.id)+'/shares','POST',{email,role,days}),
    room:(path:string,offset:number,screenAfter:number)=>call<Room>(path+'?offset='+offset+'&screenAfter='+screenAfter),
    terminalInput:(path:string,data:string)=>call<{cursor:number}>(path+'/input','POST',{data}),
    link:(id:string,revoke:boolean)=>call<LiveInvitation>('/live/'+id+'/link','POST',{revoke}),
    settings:()=>call<Settings>('/settings'),
    configure:(v:Settings)=>call<Settings>('/settings','PUT',v),
    restoreSettings:()=>call<Settings>('/settings/restore','POST',{}),
    trySsh:(stage:string,profile?:string)=>call<{message:string}>('/settings/ssh','POST',{stage,profile}),
    sample:(stage:string,profile?:string)=>call<{model:string;answer:string}>('/settings/try','POST',{stage,profile}),
    directory:()=>call<Directory>('/admin'),
    team:(v:Team)=>call('/admin/groups','PUT',v),
    deleteTeam:(name:string)=>call('/admin/groups/'+encodeURIComponent(name),'DELETE'),
    setUser:(p:Person)=>call('/admin/users/'+p.id,'PUT',{admin:!!p.admin,configure:!!p.configure}),
    sync:()=>call<{count:number}>('/admin/sync','POST'),
    search:(options:Record<string,string>)=>call<Answer>('/search?'+new URLSearchParams(options)),
    documents:()=>call<DocumentInfo[]>('/documents'),
    changes:()=>call<Change[]>('/document-changes'),
    convert:(path:string,blob:Blob)=>call<DocumentInfo>('/convert?path='+encodeURIComponent(path),'POST',blob),
    document:(id:string)=>call<Document>('/documents/'+id),
    index:(path:string,body:string)=>call<{id:string}>('/documents','POST',{path,body}),
    unindex:(id:string)=>call('/documents/'+id,'DELETE'),
    jobs:()=>call<Job[]>('/jobs'),
    trials:()=>call<Pick<Trial,'id'|'title'|'session'|'created'>[]>('/trials'),
    trial:(id:string,reveal=false)=>call<Trial>('/trials/'+id+'?reveal='+(reveal?1:0)),
    compare:(session:string,left:string,right:string)=>call<{id:string}>('/trials','POST',{session,left,right}),
    vote:(id:string,v:Verdict)=>call('/trials/'+id+'/votes','POST',v),
    experiments:(synthetic:boolean)=>call<{candidates:Candidate[];rows:ExampleCount[]}>('/experiments?synthetic='+(synthetic?1:0)),
    train:(name:string,synthetic:boolean)=>call<Candidate>('/experiments','POST',{name,synthetic}),
    promote:(id:string,reason:string)=>call('/experiments/'+id+'/promote','POST',{reason}),
    classify:(id:string)=>call('/sessions/'+id+'/classify','POST',{}),
    job:(id:string)=>call<Job&{current:string}>('/jobs/'+id),
    analyze:(s:Session,opt:RunOptions)=>call<{id:string}>(url(s.id)+'/analysis','POST',opt),
    control:(j:Job,action:string)=>call('/jobs/'+j.id+'/'+action,'POST'),
    guides:()=>call<Guide[]>('/guides'),
    guide:(id:string)=>call<Guide>('/guides/'+id),
    draft:(session:string,other?:string,anchors?:import('../../../shared-types/align').Match[])=>call<Guide>('/guides','POST',{session,other,anchors}),
    readerLink:(g:Guide,revision:number,revoke=false)=>call<Invitation>('/guides/'+g.id+'/link','POST',{revision,revoke}),
    readEdition:(code:string)=>call<Edition>('/read/'+code),
    readerAttempt:(code:string,v:object)=>call('/read/'+code+'/attempts','POST',v),
    editGuide:(g:Guide)=>call<Guide>('/guides/'+g.id,'PUT',g),
    publish:(g:Guide)=>call<Guide>('/guides/'+g.id+'/publish','POST',{revision:g.revision}),
    attempt:(g:Guide,v:object)=>call<Guide>('/guides/'+g.id+'/attempts','POST',v),
    deleteGuide:(g:Guide)=>call('/guides/'+g.id,'DELETE')
}
