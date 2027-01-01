import type {Router} from 'express'
import {origin} from '../settings'
const str={type:'string'}
const num={type:'number'}
const yes={type:'boolean'}
const array=(items:object=str)=>({type:'array',items})
const object=(properties:object)=>({type:'object',properties})
const credentials={type:'string',writeOnly:true,format:'password'}
const revision={type:'integer',minimum:1}
const model=object({provider:{type:'string',enum:['rules','ollama','llamacpp','cloudtemple','openai','legacy','ssh']},
    ssh:object({host:str,port:num,user:str,auth:{type:'string',enum:['agent','password','key']},secret:credentials,engine:{type:'string',enum:['ollama','llamacpp']},gguf:str}),
    model:str,url:str,key:credentials,revision:str,alternatives:array(),context:num,output:num,thinking:num,threads:num,local:yes,
    temperature:num,attempts:num,timeout:num,effort:str,raw:yes,inputPrice:num,outputPrice:num})
const configuration={promptStyle:{type:'string',enum:['trained','conversation']},boundaries:model,annotate:model,profiles:array(object({id:str,name:str,stage:str,model})),localRequests:num,requests:num,concurrency:num,
    sharedPrefix:yes,keepTraces:yes,allowCloud:yes,allowOriginal:yes,terms:array(),summaryWordLimit:num,maxRetries:num,traceHours:num}
const legacy={title:str,content:str,durationSeconds:num,jobId:str,analyze:yes,rules:yes}
const clip={start:num,end:num,days:num,revision,purpose:str}
const access={role:{type:'string',enum:['editor','viewer','remove']},days:num}
const forms:Record<string,Record<string,unknown>>={
    signup:{email:str,password:{type:'string',format:'password'},name:str},
    login:{email:str,password:{type:'string',format:'password'}},
    me:{email:str,password:str,current:str,name:str},
    sessions:{title:str,cast:str,retainOriginal:yes,source:str,license:str,consent:str,archive:yes,preview:yes,project:str,separate:yes,layerInto:str},
    notes:{start:num,end:num,kind:str,text:str,layer:str,reason:str,effect:str,fix:str,status:str,revision,depth:num,result:str,tool:str,parent:str,evidence:array(),subtools:array()},
    layers:{id:str,name:str,color:str,position:num},
    automation:{note:str,event:str,preimage:str,revision:num},
    devices:{label:str,days:num},
    uploads:{size:num,hashes:array()},complete:{title:str,project:str,source:str,archive:yes,preview:yes,retainOriginal:yes},
    analysis:{rules:yes,promptStyle:{type:'string',enum:['trained','conversation']},boundaryModel:str,annotateModel:str,boundaryProfile:str,annotateProfile:str,allowThinking:yes,summaryWordLimit:num},
    timeline:{revision:num,action:{type:'string',enum:['split','join','resume','decision','restore','challenge']},id:str,ids:{type:'array',items:str},at:num,start:num,end:num,with:str,index:num,status:str,reason:str},
    live:{title:str,control:yes,header:{type:'object',example:{version:2,width:80,height:24}}},
    shares:{email:str,role:{type:'string',enum:['editor','viewer','remove']},days:num},
    input:{data:str},guides:{session:str,other:str,anchors:array(object({a:str,b:str}))},documents:{path:str,body:str},
    questions:{text:str,at:num,options:array(),answer:str,clip:str,deferred:yes,revision},link:{revoke:yes,revision},
    excerpt:{text:str},excerpts:clip,preview:clip,answer:{name:str,answer:str},pointer:{play:yes,at:num,note:str},
    providers:{id:str,name:str,issuer:str,clientId:str,secret:credentials,enabled:yes,trustEmail:yes,domains:array(),allowNew:yes,linkExisting:yes},
    legacy,'terminal-sessions':legacy,config:configuration,settings:configuration,try:{stage:str,profile:str},ssh:{stage:str,profile:str},
    mcp:{id:num,jsonrpc:{type:'string',example:'2.0'},method:{type:'string',example:'tools/list'},params:object({name:str,arguments:{type:'object'}})},
    attempts:{revision,environment:str,step:num,note:str,verdict:str,recording:str,observation:str},publish:{revision},
    trials:{session:str,left:str,right:str},votes:{at:num,winner:str,reason:str,seconds:num},experiments:{name:str,synthetic:yes},
    promote:{reason:str},audio:{caption:str,speaker:str,role:str},share:{days:num,excerpt:yes,revoke:yes},
    groups:{name:str,members:{type:'array',items:str},admin:yes,configure:yes,remote:str},
    users:{admin:yes,configure:yes}
}
const paths_for_write:Record<string,Record<string,unknown>>={
    '/live/{id}':{seq:num,frames:array(array({})),screen:array(array({})),screenEpoch:num,screenReset:yes,done:yes},'/sessions/{id}/groups':{team:str,...access},
    '/legacy/jobs':legacy,'/terminal-sessions/share':{terminalSessionId:str,targetUserId:str,targetEmail:str},
    '/sessions/{id}':{title:str,project:str,mission:str,plan:str,environment:str,checks:array(),related:array(),offsets:{type:'object'},tags:array(),license:str,consent:str,training:yes,allowCloud:yes,revision},
    '/guides/{id}':{revision,title:str,description:str,parameters:array(object({name:str,example:str,kind:str,tested:array()})),
        instructions:array(object({id:str,title:str,detail:str,command:str,reason:str,expected:str,branch:str,requires:array(),hints:array(),check:str,
        sources:array(object({session:str,revision,start:num,end:num,note:str,event:str,fingerprint:str}))}))}
}
const query_parameters:Record<string,string[]>={
    search:['q','mode','session','kind','project','source','path','format','tool','tag','since','until','at','end','semantic','limit'],
    input:['after'],cast:['mode'],join:['offset','limit','screenAfter'],live:['offset','limit'],'document-changes':['since','path','format','q','limit'],convert:['path'],
    trials:['reveal'],experiments:['synthetic'],export:['draft'],markdown:['revision'],offline:['revision']
}
const binary={schema:{type:'string',format:'binary'}}
/** The most common requests have executable samples. All others accept JSON, except raw file uploads. */
function payload(url:string,entity:string,method:string){
    if(url==='/ingest'||url==='/uploads/{id}/{index}')return {'application/octet-stream':binary}
    if(url==='/convert')return {'application/pdf':binary,'image/png':binary,'image/jpeg':binary}
    if(entity==='audio'&&method==='post')return {'audio/webm':binary,'audio/ogg':binary}
    const fields=paths_for_write[url]??forms[entity]??{}
    const examples:Record<string,object>={
        '/sessions':{title:'First recording',cast:'{"version":2,"width":80,"height":24}\n[0.1,"o","$ pwd\\n"]\n[1,"o","/work\\n"]\n'},
        '/sessions/{id}/analysis':{rules:true},'/sessions/{id}/notes':{start:0,end:1,text:'Check the current directory'},
        '/mcp':{jsonrpc:'2.0',id:1,method:'tools/list'}
    }
    return {'application/json':{schema:{type:'object',properties:fields,additionalProperties:true},example:examples[url]}}
}
interface Layer {route?:{path:string;methods:Record<string,boolean>}}
/** Route inventory is generated from the same routers as the service. */
export function specification(routers:Router[]){
    const paths:Record<string,Record<string,unknown>>={}
    for(const router of routers)for(const layer of router.stack as Layer[]){
        if(!layer.route)continue
        const url=layer.route.path.replace(/:(\w+)/g,'{$1}')
        const parts=url.split('/').filter(Boolean)
        const tag=parts[0],entity=parts.filter(p=>!p.includes('{')).at(-1)!
        const parameters=parts.filter(p=>p.startsWith('{')).map(part=>({in:'path',name:part.slice(1,-1),required:true,schema:str}))
        const query=query_parameters[entity]??[]
        for(const name of query)parameters.push({in:'query',name,required:false,schema:str})
        for(const method of Object.keys(layer.route.methods)){
            const body=payload(url,entity,method)
            const route=paths[url]??={}
            route[method]={tags:[tag],parameters,summary:method.toUpperCase()+' '+url,
                operationId:method+'_'+parts.join('_').replace(/[{}-]/g,''),
                ...(['put','patch','post'].includes(method)?{requestBody:{content:body}}:{}),
                security:['join','signup','login','sso','providers','excerpt','answer','read','health'].includes(tag)||url==='/legacy/health'?[]:[{Bearer:[]},{Cookie:[]}],
                responses:{'2XX':{description:'Request accepted',content:['export','cast','markdown','offline'].includes(entity)?{'application/octet-stream':binary}:{'application/json':{schema:{}}}},
                    '4XX':{description:'Invalid input, access or revision',content:{'application/json':{schema:object({error:str})}}},'5XX':{description:'Service error'}}}
        }
    }
    return {openapi:'3.0.3',info:{title:'AutoDocs',version:'0.1.0'},servers:[{url:origin+'/api'}],components:{securitySchemes:{Bearer:{type:'http',scheme:'bearer'},Cookie:{type:'apiKey',in:'cookie',name:'autodocs'}}},paths}
}
