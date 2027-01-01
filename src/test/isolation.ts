// External
import {randomBytes} from 'node:crypto'
import {join} from 'node:path'

/** Configure synthetic workspaces before importing anything that can open the store or call a provider. */
export function isolate(root:string,port:number):string {
    const base='http://127.0.0.1:'+port
    const harness=new Set(['AUTODOCS_BIN','AUTODOCS_PYTHON','AUTODOCS_OUTPUT','AUTODOCS_TEST_PORT'])
    for(const name of Object.keys(process.env)){
        if(harness.has(name))continue
        if(/^(AUTODOCS_|CLOUDTEMPLE_|GOOGLE_CLIENT_|LDAP_|LLAMACPP_|MODEL[01]_|OLLAMA_|OPENAI_|SUMMARY_WORD_LIMIT$|MAX_NEW_TOKENS$)/.test(name)){
            delete process.env[name]
        }
    }
    Object.assign(process.env,{
        AUTODOCS_BACKEND:'sqlite',AUTODOCS_HOME:root,
        AUTODOCS_CONFIG_FILE:join(root,'config.json'),
        AUTODOCS_URL:base,
        PORT:String(port),
        HOST:'127.0.0.1',
        AUTODOCS_STRICT:'0',
        AUTODOCS_SIGNUP:'open',
        LLM_BACKEND:'rules',
        SSO_SECRET_KEY:randomBytes(32).toString('base64'),
        AUTODOCS_OIDC:'[]'
    })
    return base
}
