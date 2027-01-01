import {db,postgres_url} from '../store'
import type {Express} from 'express'
import {port,origin} from '../settings'
import {bootJobs} from '../analysis/jobs'
export async function serve(app:Express):Promise<void>{
    if(postgres_url){
        const {connect_postgres}=await import('../storage/postgres')
        await connect_postgres(db,postgres_url)
    }
    const address=process.env.HOST||'127.0.0.1'
    const server=app.listen(port,address,()=>{
        bootJobs()
        console.log(JSON.stringify({type:'result',service:'AutoDocs',url:origin}))
    })
    for(const event of ['SIGINT','SIGTERM'])process.once(event,()=>server.close(()=>{
        void import('../analysis/ssh').then(module=>module.close_ssh()).then(()=>process.exit(0),()=>process.exit(1))
    }))
    for(const event of ['uncaughtException','unhandledRejection'])process.once(event,(e:unknown)=>{
        console.error(JSON.stringify({type:'error',event,message:e instanceof Error?e.message:'Unhandled failure'}))
        process.exit(1)
    })
}
