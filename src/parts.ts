// External
import {createHash} from 'node:crypto'
// Ours
import {PART_BYTES,MAX_TRANSFER,type UploadParts} from '../shared-types/imports'
import {uuid,requireThat} from './domain/errors'

interface Batch extends UploadParts {owner:string;hashes:string[];parts:Buffer[]}
/** Keep interrupted transfers only in bounded memory, isolated by the authenticated owner. */
export class Transfers {
    private readonly batches=new Map<string,Batch>()
    private readonly duration=30*60*1000
    private readonly budget=4*MAX_TRANSFER
    private used=0
    private progress({id,next,size,expires}:Batch):UploadParts{return {id,next,size,expires}}
    private find(owner:string,id:string):Batch{
        const batch=this.batches.get(id)
        requireThat(batch&&batch.owner===owner&&batch.expires>Date.now(),'Transfer expired. Select the same file again.',410)
        return batch
    }
    private remove(batch:Batch):void{
        for(const bytes of batch.parts)this.used-=bytes.length
        this.batches.delete(batch.id)
    }
    /** Release memory independently of new uploads. */
    expire():void{for(const row of this.batches.values())if(row.expires<=Date.now())this.remove(row)}
    /** An ordered vector of digests detects changes anywhere in the file after reload. */
    open(owner:string,size:number,hashes:string[]):UploadParts{
        requireThat(size>0&&size<=MAX_TRANSFER&&hashes.length===Math.ceil(size/PART_BYTES),'Incorrect file size or number of parts')
        this.expire()
        let count=0
        for(const item of this.batches.values()){
            if(item.owner!==owner)continue
            count++
            if(item.size===size&&hashes.every((h,i)=>h===item.hashes[i]))return this.progress(item)
        }
        requireThat(count<8&&this.batches.size<256,'Too many open transfers',429)
        const batch={owner,id:uuid(),next:0,size,hashes,expires:Date.now()+this.duration,parts:[]}
        this.batches.set(batch.id,batch)
        return this.progress(batch)
    }
    /** Reject skipped or corrupt chunks. Retrying an identical acknowledged part is safe. */
    accept(owner:string,id:string,index:number,data:Buffer):UploadParts{
        const batch=this.find(owner,id)
        requireThat(index>=0&&index<=batch.next&&index<batch.hashes.length,'Unexpected upload offset',409)
        requireThat(data.length===Math.min(PART_BYTES,batch.size-index*PART_BYTES),'Unexpected part size')
        requireThat(createHash('sha256').update(data).digest('hex')===batch.hashes[index],'This recording changed during upload',409)
        if(index===batch.next){
            requireThat(this.used+data.length<=this.budget,'Workspace transfer memory is busy. Retry later.',503)
            batch.parts.push(data)
            this.used+=data.length
            batch.next++
        }
        batch.expires=Date.now()+this.duration
        return this.progress(batch)
    }
    /** Transfer ownership of the complete byte sequence to the same importer used for small files. */
    finish(owner:string,id:string):Buffer{
        const batch=this.find(owner,id)
        requireThat(batch.next===batch.hashes.length,'Some parts have not arrived',409)
        const data=Buffer.concat(batch.parts,batch.size)
        this.remove(batch)
        return data
    }
}
