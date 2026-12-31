// External
import express from 'express'
import path from 'node:path'
// Ours
import {application} from './app'

/** Serve the compiled Vue application and JSON endpoints on one origin. */
export function site():express.Express{
    const app=application(),root=path.resolve(process.env.WEB_DIST||'dist')
    app.use(express.static(root))
    app.get('/{*path}',(_req,res)=>{res.sendFile(path.join(root,'index.html'))})
    return app
}
