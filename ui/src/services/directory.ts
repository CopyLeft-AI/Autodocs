// Ours
import {api} from './api'

interface ReadDirectory {kind:'directory';name:string;values():AsyncIterableIterator<ReadDirectory|FileSystemFileHandle>}
interface Picker {showDirectoryPicker?:(options:{mode:'read'})=>Promise<ReadDirectory>}
const supported=/\.(?:txt|md|mdx|rst|csv|json|yaml|yml|log|adoc|org|toml|conf|pdf|png|jpe?g)$/i
const convert=/\.(?:pdf|png|jpe?g)$/i
export const can_watch=!!(window as Picker).showDirectoryPicker
export interface Scan {total:number;updated:string[];removed:string[];failed:string[]}
interface FileVersion {stamp:string;name:string}

/** Read only the chosen folder. Do not retain handles or receive access after the view closes. */
async function* walk(folder:ReadDirectory,base:string,signal:AbortSignal):AsyncGenerator<{file:File;path:string}> {
    for await(const entry of folder.values()){
        signal.throwIfAborted()
        const path=base+'/'+entry.name
        if(entry.name.startsWith('.')||['target','node_modules','dist','vendor'].includes(entry.name))continue
        if(entry.kind==='directory'){
            yield* walk(entry,path,signal)
            continue
        }
        if(supported.test(entry.name))yield {file:await entry.getFile(),path}
    }
}

/** PDF and image extraction needs a separately configured local Docling server. */
export async function upload_document(file:File,path:string):Promise<void> {
    if(!supported.test(file.name))throw new Error('Unsupported file type')
    if(file.size>(convert.test(file.name)?16*1024*1024:5000000))throw new Error('Document too large')
    if(convert.test(file.name))await api.convert(path,file)
    else await api.index(path,await file.text())
}

/** Changes create versions. Disappearing files are reported for explicit removal. */
export async function choose_folder():Promise<(signal:AbortSignal)=>Promise<Scan>> {
    const folder=await (window as Picker).showDirectoryPicker!({mode:'read'})
    let known=new Map<string,FileVersion>()
    return async signal=>{
        const current=new Map<string,FileVersion>()
        const result:Scan={total:0,updated:[],removed:[],failed:[]}
        for await(const {file,path} of walk(folder,folder.name,signal)){
            if(++result.total>500)throw new Error('Choose a smaller folder. Up to 500 reference files can be watched at once.')
            const stamp=file.size+'-'+file.lastModified
            const prior=known.get(path)
            if(prior?.stamp!==stamp){
                try{
                    signal.throwIfAborted()
                    await upload_document(file,path)
                    result.updated.push(path)
                }catch(e){
                    result.failed.push(path+' · '+(e instanceof Error?e.message:'Could not index'))
                    if(prior)current.set(path,prior)
                    continue
                }
            }
            current.set(path,{name:file.name,stamp})
        }
        for(const path of known.keys())if(!current.has(path))result.removed.push(path)
        known=current
        return result
    }
}
