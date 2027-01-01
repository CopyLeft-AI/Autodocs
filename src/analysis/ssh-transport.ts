import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Problem, requireThat } from '../domain/errors'
import type { SshConfig } from '../../shared-types/models'
import { ssh_target } from './ssh-validation'

export interface Child {
    process: ReturnType<typeof spawn>
    done: Promise<number>
    output: () => string
    diagnostic: () => string
    running: () => boolean
}

function ssh_env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME']) {
        if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    return env
}

function launch(args: string[], env = ssh_env()): Child {
    const process = spawn('ssh', args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = '', diagnostic = '', running = true
    process.stdin?.on('error', () => {})
    process.stdout?.on('data', chunk => { if (output.length < 4096) output += String(chunk).slice(0, 4096 - output.length) })
    process.stderr?.on('data', chunk => { if (diagnostic.length < 4096) diagnostic += String(chunk).slice(0, 4096 - diagnostic.length) })
    const done = new Promise<number>(resolve => {
        process.once('error', () => { running = false; resolve(-1) })
        process.once('close', code => { running = false; resolve(code ?? -1) })
    })
    return { process, done, output: () => output, diagnostic: () => diagnostic, running: () => running }
}

export function interruptible<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = (): void => reject(signal.reason)
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
        work.then(value => { signal.removeEventListener('abort', abort); resolve(value) },
            error => { signal.removeEventListener('abort', abort); reject(error) })
    })
}

export function wait_ssh(ms: number, signal: AbortSignal): Promise<void> {
    return interruptible(Bun.sleep(ms), signal)
}

async function local_port(): Promise<number> {
    const listener = createServer()
    return new Promise((resolve, reject) => {
        listener.once('error', reject)
        listener.listen(0, '127.0.0.1', () => {
            const address = listener.address()
            listener.close(error => {
                if (error || !address || typeof address === 'string') reject(new Problem(502, 'Could not reserve a loopback port'))
                else resolve(address.port)
            })
        })
    })
}

/** OpenSSH sends a single remote shell command. Quote every value for that shell. */
const shell_word = (value: string): string => "'" + value.replaceAll("'", "'\"'\"'") + "'"

function ssh_failure(child: Child, code: number): Problem {
    const message = child.diagnostic()
    if (code === -1) return new Problem(502, 'The OpenSSH client could not be started or the connection closed')
    if (/host key verification failed|host identification has changed|no .* host key is known/i.test(message)) {
        return new Problem(502, 'Verify the SSH host key in the server account known hosts file')
    }
    if (/permission denied|authentication failed/i.test(message)) return new Problem(502, 'SSH authentication failed')
    return new Problem(502, 'Could not connect to the SSH host')
}

export class SshTransport {
    private readonly directory: string
    private readonly socket: string
    private readonly credential: string
    private readonly askpass: string
    private readonly children = new Set<Child>()
    private master?: Child
    private closing?: Promise<void>

    constructor() {
        const root = process.env.AUTODOCS_SSH_RUNTIME_DIR || process.env.XDG_RUNTIME_DIR || tmpdir()
        requireThat(isAbsolute(root) && !/[%\r\n]/.test(root), 'Set an absolute SSH runtime directory')
        requireThat(Buffer.byteLength(join(root, 'adssh-XXXXXX', 'control')) <= 86, 'Choose a shorter SSH runtime directory')
        this.directory = mkdtempSync(join(root, 'adssh-'))
        this.socket = join(this.directory, 'control')
        this.credential = join(this.directory, 'credential')
        this.askpass = join(this.directory, 'askpass')
    }

    async connect(config: SshConfig, signal: AbortSignal): Promise<void> {
        const host = ssh_target(config)
        const config_path = process.env.AUTODOCS_SSH_CONFIG
        requireThat(!config_path || isAbsolute(config_path), 'Set an absolute OpenSSH configuration path')
        const args = ['-M', '-N', '-T', '-S', this.socket,
            '-o', 'ControlPersist=no', '-o', 'ForkAfterAuthentication=no', '-o', 'RemoteCommand=none',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'ClearAllForwardings=yes',
            '-o', 'PermitLocalCommand=no', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'Tunnel=no',
            '-o', 'ConnectTimeout=12', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2']
        if (config_path) args.push('-F', config_path)
        if (config.port !== 22) args.push('-p', String(config.port))
        if (config.user) args.push('-l', config.user)
        const env = ssh_env()
        try {
            if (config.auth !== 'agent') {
                const secret = config.secret!.replaceAll('\r\n', '\n')
                writeFileSync(this.credential, secret.endsWith('\n') ? secret : secret + '\n', { mode: 0o600, flag: 'wx' })
                args.push('-o', 'IdentityAgent=none')
                if (config.auth === 'key') {
                    args.push('-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey', '-i', this.credential)
                } else {
                    writeFileSync(this.askpass, '#!/bin/sh\nexec cat -- "$AUTODOCS_SSH_CREDENTIAL_FILE"\n', { mode: 0o700, flag: 'wx' })
                    env.SSH_ASKPASS = this.askpass
                    env.SSH_ASKPASS_REQUIRE = 'force'
                    env.AUTODOCS_SSH_CREDENTIAL_FILE = this.credential
                    args.push('-o', 'BatchMode=no', '-o', 'NumberOfPasswordPrompts=1', '-o', 'PreferredAuthentications=password,keyboard-interactive')
                }
            }
            this.master = launch([...args, '--', host], env)
            const ready = AbortSignal.any([signal, AbortSignal.timeout(20000)])
            while (this.master.running()) {
                if (existsSync(this.socket) && await this.control(['-O', 'check'], ready) === 0) return
                await wait_ssh(150, ready)
            }
            throw ssh_failure(this.master, await this.master.done)
        } finally {
            this.remove_file(this.credential)
            this.remove_file(this.askpass)
        }
    }

    private remove_file(path: string): void {
        if (existsSync(path)) unlinkSync(path)
    }

    private attach(args: string[]): Child {
        requireThat(this.master?.running() && existsSync(this.socket), 'The SSH connection closed', 502)
        // A slave must use the authenticated socket and never start a second connection.
        const child = launch(['-F', '/dev/null', '-S', this.socket, '-T', '-o', 'BatchMode=yes', '-o', 'ProxyCommand=false', ...args])
        this.children.add(child)
        void child.done.then(() => this.children.delete(child))
        return child
    }

    private async control(args: string[], signal: AbortSignal): Promise<number> {
        const child = this.attach([...args, 'localhost'])
        try { return await interruptible(child.done, signal) }
        finally { if (child.running()) child.process.kill() }
    }

    async forward(remote: number, signal: AbortSignal): Promise<string> {
        for (let attempt = 0; attempt < 4; attempt++) {
            signal.throwIfAborted()
            const port = await local_port()
            if (await this.control(['-O', 'forward', '-L', `127.0.0.1:${port}:127.0.0.1:${remote}`], signal) === 0) {
                return `http://127.0.0.1:${port}`
            }
        }
        throw new Problem(502, 'Could not open an SSH loopback tunnel')
    }

    command(script: string, values: string[]): Child {
        return this.attach(['localhost', ['sh', '-c', shell_word(script), 'autodocs', ...values.map(shell_word)].join(' ')])
    }

    is_alive(): boolean { return this.master?.running() === true }

    close(): Promise<void> {
        return this.closing ??= this.stop()
    }

    private async stop(): Promise<void> {
        const children = [...this.children]
        for (const child of children) child.process.stdin?.end()
        await Promise.race([Promise.all(children.map(child => child.done)), Bun.sleep(2000)])
        for (const child of children) if (child.running()) child.process.kill()
        if (this.master?.running()) {
            this.master.process.kill()
            await Promise.race([this.master.done, Bun.sleep(1000)])
            if (this.master.running()) {
                this.master.process.kill('SIGKILL')
                await this.master.done
            }
        }
        this.remove_file(this.socket)
        this.remove_file(this.credential)
        this.remove_file(this.askpass)
        rmdirSync(this.directory)
    }
}
