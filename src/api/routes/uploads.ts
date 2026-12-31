// External
import express from 'express'
import {z} from 'zod'
// Ours
import {logged} from '../access'
import {ingest} from '../../ingest'
import {Transfers} from '../../parts'
import {requireThat} from '../../domain/errors'
import {MAX_TRANSFER,PART_BYTES} from '../../../shared-types/imports'

const router=express.Router()
const transfers=new Transfers()
setInterval(()=>transfers.expire(),30000).unref()
router.post('/uploads',(req,res)=>{
    const actor=logged(req)
    const v=z.object({size:z.number().int().positive().max(MAX_TRANSFER),hashes:z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(MAX_TRANSFER/PART_BYTES)}).parse(req.body)
    res.json(transfers.open(actor.id,v.size,v.hashes))
})
router.put('/uploads/:id/:index',(req,_res,next)=>{logged(req);next()},express.raw({type:'application/octet-stream',limit:PART_BYTES}),(req,res)=>{
    const actor=logged(req)
    requireThat(Buffer.isBuffer(req.body),'Upload a binary part')
    res.json(transfers.accept(actor.id,String(req.params.id),z.coerce.number().int().parse(req.params.index),req.body))
})
router.post('/uploads/:id/complete',(req,res)=>{
    const actor=logged(req)
    const data=transfers.finish(actor.id,req.params.id)
    const imported=ingest(actor,{...req.body,cast:data.toString(req.body.archive?'base64':'utf8')})
    res.status(imported.duplicate||req.body.preview?200:201).json(imported)
})
export default router
