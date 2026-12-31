// External
import express from 'express'
// Ours
import {application} from './app'
import {serve} from './serve'

/** Serve the old root and job URLs as a separate entry point. Use only one scheduler per workspace. */
const app=express()
app.use((req,_res,next)=>{
    if(req.path==='/'||req.path==='/health'||req.path==='/config'||/^\/jobs(?:\/|$)/.test(req.path))req.url='/api/legacy'+req.url
    if(req.path==='/docs')req.url='/api/docs'
    if(req.path==='/openapi.json')req.url='/api/openapi.json'
    next()
})
app.use(application())
await serve(app)
