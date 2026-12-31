/** A stage waiting for capacity can be cancelled without holding up later sessions. */
interface Waiting {
    open:()=>void
    signal:AbortSignal
    cancel:()=>void
}

/** Apply one first-come, first-served ceiling to a class of inference requests. */
export class Capacity {
    private active=0
    private waiting=new Set<Waiting>()
    constructor(private limit:number){}
    /** A point-in-time count excludes completed calls and includes resource waiters only. */
    summary():{active:number;waiting:number;limit:number}{
        return {active:this.active,waiting:this.waiting.size,limit:this.limit}
    }
    /** New limits apply immediately to waiting requests. In-flight work may finish. */
    resize(limit:number):void{
        this.limit=limit
        this.drain()
    }
    /** Once granted, the caller owns the slot until the returned release function is called. */
    acquire(signal:AbortSignal):Promise<()=>void>{
        return new Promise((resolve,reject)=>{
            if(signal.aborted){reject(signal.reason);return}
            const entry:Waiting={
                open:()=>{
                    this.active++
                    let released=false
                    resolve(()=>{
                        if(released)return
                        released=true
                        this.active--
                        this.drain()
                    })
                },
                signal,
                cancel:()=>{
                    this.waiting.delete(entry)
                    reject(signal.reason)
                }
            }
            this.waiting.add(entry)
            signal.addEventListener('abort',entry.cancel,{once:true})
            this.drain()
        })
    }
    /** Grant only to the oldest callers still eligible to spend a request. */
    private drain():void{
        for(const entry of this.waiting){
            if(this.active>=this.limit)break
            this.waiting.delete(entry)
            entry.signal.removeEventListener('abort',entry.cancel)
            if(entry.signal.aborted)entry.cancel()
            else entry.open()
        }
    }
}

/** A single consumer sleeps until an event closes, the producer ends, or the run stops. */
export class EventSignal{
    private wake?:()=>void
    /** Call immediately after checking the predicate with no asynchronous gap. */
    wait(signal:AbortSignal):Promise<void>{
        return new Promise(resolve=>{
            if(signal.aborted){resolve();return}
            this.wake=()=>{
                signal.removeEventListener('abort',this.send)
                this.wake=undefined
                resolve()
            }
            signal.addEventListener('abort',this.send,{once:true})
        })
    }
    /** Interrupt the waiting consumer. Multiple messages can share a wakeup. */
    send=():void=>{this.wake?.()}
}
