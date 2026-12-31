import {ref} from 'vue'
export const notice=ref(''),problem=ref(false)
let timer:ReturnType<typeof setTimeout>
export function notify(message:unknown){
    clearTimeout(timer)
    problem.value=message instanceof Error
    notice.value=message instanceof Error?message.message:String(message)
    if(!problem.value)timer=setTimeout(()=>{notice.value=''},4000)
}
