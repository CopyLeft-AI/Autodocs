/** Only expose failures with deliberately public messages. */
export class Problem extends Error {
    constructor(public status:number, message:string) {super(message)}
}
/** Assert an input or state invariant before committing changes. */
export function requireThat(condition:unknown,message:string,status=400):asserts condition{
    if(!condition) throw new Problem(status,message)
}
export const uuid=()=>crypto.randomUUID() as string
export const now=()=>new Date().toISOString()
export const concise=(t:unknown,max=500)=>typeof t==='string'? t.trim().slice(0,max):''
export function second(value:unknown,max:number):number{
    requireThat(typeof value==='number' && Number.isFinite(value)&&value>=0&&value<=max,'Choose a time inside the recording')
    return value
}
