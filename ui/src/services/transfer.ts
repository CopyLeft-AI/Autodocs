// Ours
import {PART_BYTES,MAX_TRANSFER,type ImportOptions,type ImportResult} from '../../../shared-types/imports'
import {api} from './api'

/** Fingerprint all chunks to resume only an identical file under this account. No raw file is kept in browser storage. */
async function parts(file:File,options:ImportOptions,on_progress:(percent:number)=>void):Promise<ImportResult>{
    const hashes:string[]=[]
    const chunk=(i:number)=>file.slice(i*PART_BYTES,Math.min(file.size,(i+1)*PART_BYTES),'application/octet-stream')
    for(let i=0;i<Math.ceil(file.size/PART_BYTES);i++){
        const digest=await crypto.subtle.digest('SHA-256',await chunk(i).arrayBuffer())
        hashes.push(Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join(''))
    }
    let batch=await api.upload_start(file.size,hashes)
    while(batch.next<hashes.length){
        const i=batch.next
        on_progress(Math.floor(100*i/hashes.length))
        batch=await api.upload_part(batch.id,i,chunk(i))
        if(batch.next<=i)throw new Error('Transfer interrupted. Select this file again to resume.')
    }
    on_progress(100)
    return api.upload_finish(batch.id,options)
}
/** Send small recordings in one request. A POST that might have committed is never replayed. */
export function transfer(file:File,options:ImportOptions,on_progress:(percent:number)=>void):Promise<ImportResult>{
    if(file.size>MAX_TRANSFER)throw new Error('The transfer limit is 128 MiB per recording')
    if(file.size>PART_BYTES&&globalThis.crypto?.subtle)return parts(file,options,on_progress)
    return new Promise((resolve,reject)=>{
        const request=new XMLHttpRequest()
        request.open('POST','/api/ingest')
        request.responseType='json'
        request.timeout=600000
        request.setRequestHeader('Content-Type','application/octet-stream')
        request.setRequestHeader('X-AutoDocs-Options',btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(options)))))
        request.upload.onprogress=e=>{if(e.lengthComputable)on_progress(Math.floor(100*e.loaded/e.total))}
        request.onload=()=>{
            if(request.status>=200&&request.status<300&&request.response)resolve(request.response)
            else reject(new Error(request.response?.error??'Import failed ('+request.status+')'))
        }
        request.ontimeout=()=>reject(new Error('Transfer timed out. Check the library before retrying.'))
        request.onabort=request.onerror=()=>reject(new Error('Connection interrupted. The original file is unchanged.'))
        request.send(file)
    })
}

/** Only import the selected teaching fixtures after the account holder asks for them. */
export async function examples():Promise<string[]> {
    return Promise.all(['nginx-port','nginx-port-rerun'].map(async(name,i)=>{
        const res=await fetch('/examples/'+name+'.jsonl')
        if(!res.ok)throw new Error('Example files unavailable')
        const item=await api.add({cast:await res.text(),title:i?'Serve the site on port 8080 · clean repeat':'Find the missing semicolon · failed check',
            project:'Examples',source:'Synthetic Fall 2026 example',consent:'synthetic',license:'CC0-1.0'})
        return item.id
    }))
}
