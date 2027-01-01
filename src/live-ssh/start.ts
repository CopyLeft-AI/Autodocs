import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { requireThat } from '../domain/errors'
import { endpoint } from './api'
import { create_gateway } from './gateway'
import { load_host_key, public_host_key } from './host-key'

const bind = process.env.AUTODOCS_SSH_JOIN_BIND || '127.0.0.1'
const port = Number(process.env.AUTODOCS_SSH_JOIN_PORT || '2222')
requireThat(isIP(bind) && Number.isInteger(port) && port > 0 && port <= 65535, 'Set a valid address and port for the SSH gateway')
const key_path = resolve(process.env.AUTODOCS_SSH_JOIN_HOST_KEY || resolve(process.env.AUTODOCS_HOME || '.autodocs', 'ssh-join', 'host_ed25519'))
const api = endpoint(process.env.AUTODOCS_SSH_JOIN_API || 'http://127.0.0.1:' + (process.env.PORT || '4178'))
const key = load_host_key(key_path)
const gateway = create_gateway({ api, key })
let closed = false
const stopping = (): void => {
    if (closed) return
    closed = true
    void gateway.close().catch(() => { process.exitCode = 1 })
}
gateway.server.on('error', () => {
    console.error(JSON.stringify({ type: 'error', message: 'The AutoDocs SSH gateway could not open its listen socket' }))
    process.exitCode = 1
})
gateway.server.listen(port, bind, () => {
    process.once('SIGINT', stopping)
    process.once('SIGTERM', stopping)
    const { fingerprint } = public_host_key(key)
    console.log(JSON.stringify({ type: 'result', message: 'AutoDocs SSH gateway is listening', bind, port, fingerprint }))
})
