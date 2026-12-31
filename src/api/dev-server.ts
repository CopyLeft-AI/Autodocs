import {createServer} from 'vite'
import {application} from './app'
import {serve} from './serve'
import {port} from '../settings'
const app=application()
const vite=await createServer({server:{middlewareMode:true,hmr:{port:Number(process.env.HMR_PORT??port+1)}},appType:'spa'})
app.use(vite.middlewares)
await serve(app)
