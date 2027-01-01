import express from 'express'
import type {ErrorRequestHandler} from 'express'
import {getAbsoluteFSPath} from 'swagger-ui-dist'
import {ZodError} from 'zod'
import {guard,admin} from './access'
import accounts from './routes/accounts'
import oidc from './routes/oidc'
import recordings from './routes/recordings'
import live from './routes/live'
import knowledge from './routes/knowledge'
import search from './routes/search'
import mcp from './routes/mcp'
import collaboration from './routes/collaboration'
import guides from './routes/guides'
import legacy from './routes/legacy'
import game from './routes/game'
import evaluation from './routes/evaluation'
import excerpts from './routes/excerpts'
import uploads from './routes/uploads'
import {specification} from './openapi'
import {Problem} from '../domain/errors'

const failure:ErrorRequestHandler=(e,_req,res,_next)=>{
    if(e instanceof Problem)res.status(e.status).json({error:e.message})
    else if(e instanceof ZodError)res.status(400).json({error:e.issues.map(i=>i.path.join('.')+' '+i.message).join(', ').slice(0,600)})
    else if(e instanceof SyntaxError)res.status(400).json({error:'Invalid JSON'})
    else if(e?.status===413)res.status(413).json({error:'Payload too large'})
    else {console.error(JSON.stringify({type:'error',action:'request',kind:e?.name??'Unknown',code:e?.code}));res.status(500).json({error:'Request failed. Check service configuration.'})}
}
export function application(){
    const app=express()
    app.disable('x-powered-by')
    app.use(guard)
    const routers=[accounts,oidc,recordings,live,knowledge,search,mcp,collaboration,guides,legacy,game,evaluation,excerpts,uploads]
    app.use('/api',express.json({limit:'192mb'}),...routers)
    app.get('/ml-service/docs',(req,res)=>{admin(req);res.redirect('/api/docs#/legacy')})
    app.get('/ml-service/openapi.json',(req,res)=>{admin(req);res.json(specification([legacy]))})
    app.get('/api/openapi.json',(_req,res)=>{res.json(specification(routers))})
    app.get('/api/docs',(_req,res)=>{
        res.type('html').send('<!doctype html><html lang="en"><title>AutoDocs API</title><link rel="stylesheet" href="/api/swagger/swagger-ui.css"><body><div id="api"></div><script src="/api/swagger/swagger-ui-bundle.js"></script><script>SwaggerUIBundle({url:"/api/openapi.json",dom_id:"#api",validatorUrl:null,withCredentials:true})</script></body></html>')
    })
    app.use('/api/swagger',express.static(getAbsoluteFSPath()))
    app.use('/api',(_req,res)=>{res.status(404).json({error:'Route not found'})})
    app.use(failure)
    return app
}
