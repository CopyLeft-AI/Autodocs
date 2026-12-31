// External
import express from 'express'
import {z} from 'zod'
// Ours
import {logged} from '../access'
import {create_trial,trial,trials,vote} from '../../analysis/evaluation'
import {apply_candidate,experiments,promote,train_candidate} from '../../analysis/training'
import {Scrubber} from '../../domain/privacy'
import {settings} from '../../settings'

const router=express.Router()
const id=z.string().uuid()
const reason=z.string().trim().min(1).max(2000)
router.get('/trials',(req,res)=>{res.json(trials(logged(req)))})
router.post('/trials',(req,res)=>{
    const p=logged(req),v=z.object({session:id,left:id,right:id}).parse(req.body)
    res.status(201).json({id:create_trial(p,v.session,v.left,v.right)})
})
router.get('/trials/:id',(req,res)=>{res.json(trial(logged(req),req.params.id,req.query.reveal==='1'))})
router.post('/trials/:id/votes',(req,res)=>{
    const p=logged(req)
    const v=z.object({at:z.number(),winner:z.enum(['left','right','tie','neither']),reason:z.string().max(2000),seconds:z.number().min(0).max(604800)}).parse(req.body)
    vote(p,req.params.id,{...v,reason:new Scrubber(settings().terms).text(v.reason)})
    res.json({ok:true})
})
router.get('/experiments',(req,res)=>{res.json(experiments(logged(req).id,req.query.synthetic==='1'))})
router.post('/experiments',(req,res)=>{
    const v=z.object({name:z.string().trim().min(1).max(100),synthetic:z.boolean()}).parse(req.body)
    res.status(201).json(train_candidate(logged(req).id,v.name,v.synthetic))
})
router.post('/experiments/:id/promote',(req,res)=>{
    promote(logged(req).id,req.params.id,reason.parse(req.body.reason))
    res.json({ok:true})
})
router.post('/sessions/:id/classify',(req,res)=>{
    apply_candidate(logged(req),req.params.id)
    res.json({ok:true})
})
export default router
