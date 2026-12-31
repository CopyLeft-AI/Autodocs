// External
import { closeSync, existsSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { chromium, type Browser } from 'playwright-core'

/** Keep Unix socket names short even in deeply nested isolated workspaces. */
export async function launch_browser():Promise<Browser> {
    const paths=['/usr/bin/chromium','/usr/bin/google-chrome','/snap/chromium/current/usr/lib/chromium-browser/chrome','/snap/bin/chromium','/usr/bin/chromium-browser']
    const executablePath=process.env.CHROMIUM || paths.find(p=>existsSync(p))
    const fd=process.platform==='linux' && tmpdir().length>52 ? openSync(tmpdir(),'r') : undefined
    const short=fd===undefined?tmpdir():'/proc/'+process.pid+'/fd/'+fd
    const env:Record<string,string>={TMPDIR:short}
    for(const [key,value] of Object.entries(process.env))if(value!==undefined&&key!=='TMPDIR')env[key]=value
    try {
        const browser=await chromium.launch({executablePath,env,headless:true,args:['--use-gl=angle','--use-angle=vulkan','--enable-features=Vulkan','--ozone-platform=headless']})
        if(fd!==undefined)browser.once('disconnected',()=>closeSync(fd))
        return browser
    }catch(error){
        if(fd!==undefined)closeSync(fd)
        throw error
    }
}
