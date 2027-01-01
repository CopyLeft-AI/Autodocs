import { isIP } from 'node:net'
import { Problem, requireThat } from '../domain/errors'
import type { SshConfig } from '../../shared-types/models'

/** Host aliases work with OpenSSH configuration without accepting command-line options. */
export function ssh_target(config: SshConfig): string {
    const host = config.host.trim()
    const address = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
    requireThat(isIP(address) || /^[a-z\d][a-z\d._-]{0,252}$/i.test(host), 'Enter a host name, OpenSSH alias or IP address')
    requireThat(Number.isInteger(config.port) && config.port >= 1 && config.port <= 65535, 'Enter a valid SSH port')
    requireThat(!config.user || /^[a-z\d_][a-z\d_.-]{0,63}$/i.test(config.user), 'Enter a valid SSH user name')
    requireThat(['agent', 'password', 'key'].includes(config.auth), 'Choose an SSH authentication method')
    requireThat(config.engine === 'ollama' || config.engine === 'llamacpp', 'Choose an SSH inference engine')
    if (config.auth !== 'agent') {
        const secret = config.secret ?? ''
        requireThat(secret.trim() && secret.length <= 64 * 1024 && !secret.includes('\0'), 'Set the SSH credential')
        requireThat(config.auth !== 'password' || !/[\r\n]/.test(secret), 'SSH passwords cannot contain line breaks')
    }
    return address
}

export function ssh_model_name(value: string): string {
    requireThat(/^[a-z\d][a-z\d._:/-]{0,255}$/i.test(value) && !value.includes('//') && !value.split('/').includes('..'),
        'Enter a model name or alias, such as qwen3:4b')
    return value
}

/** Accept public HTTPS download links and keep credentials out of remote command arguments. */
export function ssh_gguf(value: string | undefined): string {
    requireThat(value && value.length <= 4096 && !/[\u0000-\u0020\u007f]/.test(value), 'Enter an HTTPS GGUF download URL')
    let url: URL
    try { url = new URL(value) } catch { throw new Problem(400, 'Enter an HTTPS GGUF download URL') }
    requireThat(url.protocol === 'https:' && !url.username && !url.password && !url.hash &&
        (!url.search || url.search === '?download=true') && url.pathname.toLowerCase().endsWith('.gguf'),
        'Use a public HTTPS link to a GGUF file without credentials')
    return url.href
}
