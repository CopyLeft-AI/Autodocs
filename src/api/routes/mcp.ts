// External
import express from 'express'
import {z} from 'zod'
// Ours
import {logged} from '../access'
import {assistant_tools,run_tool} from '../../knowledge/assistant'
import {Problem} from '../../domain/errors'

const router=express.Router()
const rpc=z.object({
    jsonrpc:z.literal('2.0'),id:z.union([z.number(),z.string()]).optional(),method:z.string(),
    params:z.object({name:z.string().optional(),arguments:z.unknown().optional(),protocolVersion:z.string().optional()}).optional()
})
const versions=['2025-11-25','2025-06-18','2025-03-26','2024-11-05']
router.get('/mcp',(_req,res)=>{res.status(405).set('Allow','POST').end()})
router.post('/mcp',async(req,res)=>{
    const user=logged(req)
    const parsed=rpc.safeParse(req.body)
    if(!parsed.success){
        res.status(400).json({jsonrpc:'2.0',id:null,error:{code:-32600,message:'Invalid request'}})
        return
    }
    const {id,method,params}=parsed.data
    if(id===undefined){res.status(202).end();return}
    const base={jsonrpc:'2.0',id}
    const client=req.get('MCP-Protocol-Version')
    if(client&&!versions.includes(client)){
        res.status(400).json({...base,error:{code:-32602,message:'Unsupported protocol version'}})
        return
    }
    switch(method){
        case 'initialize':{
            const offered=params?.protocolVersion??''
            res.json({...base,result:{protocolVersion:versions.includes(offered)?offered:versions[0],capabilities:{tools:{}},serverInfo:{name:'AutoDocs',version:'0.1.0'}}})
            return
        }
        case 'ping':res.json({...base,result:{}});return
        case 'tools/list':res.json({...base,result:{tools:assistant_tools}});return
        case 'tools/call':{
            if(!params?.name||!assistant_tools.some(t=>t.name===params.name)){
                res.json({...base,error:{code:-32602,message:'Unknown tool'}});return
            }
            try{
                const result=await run_tool(user.id,params.name,params.arguments)
                const text=typeof result==='string'?result:JSON.stringify(result)
                res.json({...base,result:{content:[{type:'text',text}]}})
            }catch(error){
                const text=error instanceof Problem?error.message:'The tool could not complete this request. Check the supplied arguments.'
                res.json({...base,result:{isError:true,content:[{type:'text',text}]}})
            }
            return
        }
        default:res.json({...base,error:{code:-32601,message:'Method not found'}})
    }
})
export default router
