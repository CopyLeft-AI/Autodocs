// External
import express from 'express'
// Ours
import {logged} from '../access'
import {documents,document,index_document,remove_document,convert_document,history} from '../../knowledge/documents'
import {filters,retrieve} from '../../knowledge/retrieval'
import {concise,requireThat} from '../../domain/errors'
import {rights} from '../../store'

const router=express.Router()
router.get('/documents',(req,res)=>{res.json(documents(logged(req).id))})
router.get('/documents/:id',(req,res)=>{res.json(document(logged(req).id,req.params.id))})
router.get('/document-changes',(req,res)=>{
    const f=filters.parse(req.query)
    res.json(history(logged(req).id,{since:f.since,prefix:f.path,format:f.format,limit:f.limit,q:f.q}))
})
router.post('/documents',(req,res)=>{res.status(201).json(index_document(logged(req).id,req.body))})
router.post('/convert',express.raw({type:['application/pdf','image/png','image/jpeg'],limit:'16mb'}),async(req,res)=>{
    const p=logged(req)
    const name=concise(req.query.path,1024)
    requireThat(name&&Buffer.isBuffer(req.body),'Choose a PDF, PNG or JPEG')
    const body=await convert_document(req.body,name)
    res.status(201).json(index_document(p.id,{path:name,body}))
})
router.delete('/documents/:id',(req,res)=>{
    remove_document(logged(req).id,req.params.id)
    res.json({ok:true})
})
router.get('/search',async(req,res)=>{
    const p=logged(req)
    const f=filters.parse(req.query)
    if(f.session)requireThat(rights(f.session,p.id),'Source unavailable',404)
    res.json(await retrieve(p.id,f))
})
export default router
