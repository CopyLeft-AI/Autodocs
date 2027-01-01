import type {Model,Stage} from './models'

export const endpoints:Record<Model['provider'],string>={
    ssh:'ssh://unconfigured',
    rules:'http://127.0.0.1:8080/v1/chat/completions',
    legacy:'http://127.0.0.1:8000/',
    llamacpp:'http://127.0.0.1:8080',
    ollama:'http://127.0.0.1:11434',
    cloudtemple:'https://api.ai.cloud-temple.com/v1',
    openai:'https://api.openai.com/v1'
}

export function loopback(url:URL):boolean{
    return ['localhost','127.0.0.1','[::1]'].includes(url.hostname)
}

export function valid_endpoint(value:string):URL|undefined{
    try{
        const url=new URL(value)
        if(url.username||url.password||url.search||url.hash)return
        if(url.protocol==='https:'||url.protocol==='http:'&&loopback(url))return url
    }catch{return}
}

/** The settings preview and inference transport must resolve the same request path. */
export function request_url(m:Model,stage:Stage):URL{
    const url=new URL(m.url)
    if(m.provider==='legacy'||m.provider==='rules')return url
    const ollama=m.provider==='ollama'
    const raw=m.raw&&stage==='boundaries'&&(ollama||m.provider==='llamacpp')
    url.pathname=url.pathname.replace(/\/$/,'')
    if(url.pathname==='/')url.pathname=ollama?(raw?'/api/generate':'/api/chat'):raw?'/completions':m.provider==='llamacpp'?'/chat/completions':'/v1/chat/completions'
    else if(url.pathname.endsWith('/v1'))url.pathname+=raw?'/completions':'/chat/completions'
    else if(raw)url.pathname=url.pathname.replace(/\/chat\/completions$/,'/completions').replace(/\/api\/chat$/,'/api/generate')
    return url
}
