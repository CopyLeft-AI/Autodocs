import { createHmac, randomBytes } from 'node:crypto'
import type { SshConfig } from '../../shared-types/models'
import { Problem, requireThat } from '../domain/errors'
import { engine_runtime, inspect_hardware, ollama_ready, type SshEndpoint, start_engine } from './ssh-engine'
import { interruptible, SshTransport } from './ssh-transport'
import { ssh_gguf, ssh_model_name, ssh_target } from './ssh-validation'

const warm_interval = 2 * 60 * 1000
const lease_secret = randomBytes(32)

interface Lease {
    transport: SshTransport
    controller: AbortController
    starting: Promise<SshEndpoint>
    endpoint?: SshEndpoint
    users: number
    expiry?: ReturnType<typeof setTimeout>
}

const leases = new Map<string, Lease>()

function normalized_error(error: unknown, signal: AbortSignal): unknown {
    if (signal.aborted) return signal.reason
    if (error instanceof Problem) return error
    if (error instanceof Error && error.name === 'TimeoutError') return new Problem(504, 'SSH inference setup took too long')
    return new Problem(502, 'The remote inference engine could not be reached')
}

/** Test SSH, hardware and runtime availability without downloading a model. */
export async function check_ssh(config: SshConfig, signal: AbortSignal): Promise<string> {
    ssh_target(config)
    if (config.engine === 'llamacpp' && config.gguf) ssh_gguf(config.gguf)
    const transport = new SshTransport()
    try {
        await transport.connect(config, signal)
        const hardware = await inspect_hardware(transport, signal)
        if (config.engine === 'ollama' && await ollama_ready(await transport.forward(11434, signal), signal)) {
            return `SSH connected. NVIDIA ${hardware.name}. Existing Ollama responds on remote loopback.`
        }
        await engine_runtime(transport, config.engine, signal)
        const engine = config.engine === 'ollama' ? 'Ollama' : 'llama.cpp'
        const acceleration = hardware.legacyCuda ? ' A private instance will use the CPU on this older GPU.' : ''
        return `SSH connected. NVIDIA ${hardware.name}. ${engine} is available.${acceleration}`
    } catch (error) {
        throw normalized_error(error, signal)
    } finally { await transport.close() }
}

async function close_lease(key: string, lease: Lease): Promise<void> {
    if (leases.get(key) === lease) leases.delete(key)
    if (lease.expiry) clearTimeout(lease.expiry)
    lease.controller.abort()
    await lease.transport.close()
}

/** Close the tunnels and their private remote processes. */
export async function close_ssh(): Promise<void> {
    await Promise.all([...leases].map(([key, lease]) => close_lease(key, lease)))
}

function create_lease(key: string, config: SshConfig, model: string, gguf: string): Lease {
    const transport = new SshTransport()
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(38 * 60 * 1000)])
    const starting = (async (): Promise<SshEndpoint> => {
        await transport.connect(config, signal)
        const hardware = await inspect_hardware(transport, signal)
        if (config.engine === 'ollama') {
            const existing = await transport.forward(11434, signal)
            if (await ollama_ready(existing, signal, model)) return { url: existing }
        }
        const runtime = await engine_runtime(transport, config.engine, signal)
        return start_engine(transport, config.engine, runtime, { model, gguf, hardware }, signal)
    })()
    const lease: Lease = { transport, controller, starting, users: 0 }
    leases.set(key, lease)
    void starting.then(endpoint => { lease.endpoint = endpoint }, () => {
        if (leases.get(key) === lease) void close_lease(key, lease).catch(() => undefined)
    })
    return lease
}

/** Share one private tunnel and model instance across overlapping inference requests. */
export async function with_ssh<T>(config: SshConfig, model_name: string, signal: AbortSignal,
    run: (url: string) => Promise<T>): Promise<T> {
    const host = ssh_target(config)
    const model = ssh_model_name(model_name)
    const gguf = config.engine === 'llamacpp' ? ssh_gguf(config.gguf) : ''
    signal.throwIfAborted()
    const credential = config.auth === 'agent' ? '' : createHmac('sha256', lease_secret).update(config.secret!).digest('hex')
    const key = JSON.stringify([host, config.port, config.user, config.auth, credential, config.engine, model, gguf])
    let lease = leases.get(key)
    if (lease?.endpoint && (!lease.transport.is_alive() || lease.endpoint.child?.running() === false)) {
        void close_lease(key, lease).catch(() => undefined)
        lease = undefined
    }
    lease ??= create_lease(key, config, model, gguf)
    if (lease.expiry) clearTimeout(lease.expiry)
    lease.users++
    try {
        let endpoint: SshEndpoint
        try { endpoint = await interruptible(lease.starting, signal) }
        catch (error) { throw normalized_error(error, signal) }
        requireThat(lease.transport.is_alive(), 'The SSH connection closed', 502)
        return await run(endpoint.url)
    } finally {
        lease.users--
        if (!lease.users && leases.get(key) === lease) {
            if (!lease.endpoint) void close_lease(key, lease).catch(() => undefined)
            else {
                const owned = lease
                lease.expiry = setTimeout(() => { void close_lease(key, owned).catch(() => undefined) }, warm_interval)
                lease.expiry.unref()
            }
        }
    }
}
