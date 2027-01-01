import { once } from 'node:events'
import { Server, type ServerChannel } from 'ssh2'
import { MAX_LIVE_INPUT_BYTES } from '../../shared-types/records'
import { LiveJoin, valid_invite } from './api'

const max_clients = 32
const max_input_bytes = 16 * 1024
const update_delay = 150
// Each UTF-8 code point occupies at most four bytes. Chunk without splitting a code point.
const input_chunks = new RegExp('[\\s\\S]{1,' + Math.floor(MAX_LIVE_INPUT_BYTES / 4) + '}', 'gu')

export interface GatewayOptions {
    api: URL
    key: Buffer
}

interface Grid { cols: number; rows: number }

function resize(grid: Grid): string {
    return '\x1b[8;' + grid.rows + ';' + grid.cols + 't'
}

async function relay(channel: ServerChannel, invitation: LiveJoin, grid: Grid, controller: AbortController): Promise<void> {
    const { signal } = controller
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    let queued = 0, input = Promise.resolve(), accepts_input = false, finish = 1
    channel.pause()
    channel.once('error', () => controller.abort())
    channel.on('data', (data: Buffer) => {
        if (signal.aborted || !accepts_input) return
        queued += data.byteLength
        if (queued > max_input_bytes) {
            controller.abort()
            return
        }
        let text: string
        try { text = decoder.decode(data, { stream: true }) }
        catch { controller.abort(); return }
        input = input.then(async () => {
            if (signal.aborted || !accepts_input) return
            for (const chunk of text.match(input_chunks) ?? []) await invitation.input(chunk, signal)
        }).catch(() => { controller.abort() }).finally(() => { queued -= data.byteLength })
    })
    async function write(text: string): Promise<void> {
        signal.throwIfAborted()
        if (!channel.write(text)) await once(channel, 'drain', { signal })
    }

    try {
        let offset = 0
        let screen = 0, raw = false
        let first = true
        for (;;) {
            const feed = await invitation.feed(offset, signal, screen)
            if (!feed.control && (first || feed.active)) break
            if (raw && !feed.rawScreen) {
                if (!feed.active) finish = 0
                break
            }
            accepts_input = feed.active && feed.control && !feed.ended
            const reset = feed.screenReset || (feed.rawScreen && !raw)
            if (!first && reset) await write('\x1bc')
            if ((first || reset) && (grid.cols !== feed.width || grid.rows !== feed.height)) {
                grid = { cols: feed.width, rows: feed.height }
                await write(resize(grid))
            }
            if (first) channel.resume()
            first = false
            for (const frame of feed.frames) {
                if (frame.kind === 'output') await write(frame.text)
                else if (frame.cols !== grid.cols || frame.rows !== grid.rows) {
                    grid = { cols: frame.cols, rows: frame.rows }
                    await write(resize(grid))
                }
            }
            if (feed.ended) {
                finish = 0
                break
            }
            if (!feed.active && feed.offset === offset) break
            if (feed.offset === offset && (feed.screenOffset ?? 0) === screen) await Bun.sleep(update_delay)
            screen = feed.screenOffset ?? 0
            raw = !!feed.rawScreen
            offset = feed.offset
        }
    } catch { /* End the SSH session when its invitation or upstream connection goes away. */ }
    finally {
        accepts_input = false
        controller.abort()
        if (!channel.destroyed) {
            channel.exit(finish)
            channel.end()
        }
    }
}

/** Guests get one PTY stream and the same scoped capability as a browser guest. */
export function create_gateway(options: GatewayOptions): { server: Server; close: () => Promise<void> } {
    const clients = new Set<{ end: () => void }>()
    const server = new Server({ hostKeys: [options.key], keepaliveInterval: 10000, keepaliveCountMax: 2, ident: 'AutoDocs-live' }, client => {
        client.on('error', () => client.end())
        if (clients.size >= max_clients) {
            client.end()
            return
        }
        clients.add(client)
        const controller = new AbortController()
        const timeout = setTimeout(() => client.end(), 10000)
        let invitation: LiveJoin | undefined
        let auth_started = false, session_started = false
        const disconnected = (): void => {
            clearTimeout(timeout)
            controller.abort()
            clients.delete(client)
        }
        client.once('end', disconnected)
        client.once('close', disconnected)
        client.on('authentication', context => {
            if (auth_started || context.method !== 'none' || !valid_invite(context.username)) {
                context.reject([])
                client.end()
                return
            }
            auth_started = true
            const requested = new LiveJoin(options.api, context.username)
            void requested.feed(0, controller.signal).then(feed => {
                if (controller.signal.aborted) return
                if (!feed.active || !feed.control || feed.ended) {
                    context.reject([])
                    client.end()
                    return
                }
                invitation = requested
                context.accept()
            }).catch(() => {
                if (controller.signal.aborted) return
                context.reject([])
                client.end()
            })
        })
        client.on('request', (_accept, reject) => reject?.())
        client.on('tcpip', (_accept, reject) => reject())
        client.on('session', (accept, reject) => {
            const authorized = invitation
            if (!authorized || session_started) {
                reject()
                return
            }
            session_started = true
            const session = accept()
            let grid: Grid | undefined
            let relaying = false
            session.on('pty', (accept, reject, info) => {
                if (relaying || grid || !Number.isInteger(info.cols) || !Number.isInteger(info.rows) ||
                    info.cols < 0 || info.cols > 1000 || info.rows < 0 || info.rows > 500) {
                    reject?.()
                    return
                }
                grid = { cols: info.cols, rows: info.rows }
                accept?.()
            })
            session.on('window-change', accept => accept?.())
            session.on('env', (_accept, reject) => reject?.())
            session.on('exec', (_accept, reject) => reject?.())
            session.on('subsystem', (_accept, reject) => reject?.())
            session.on('x11', (_accept, reject) => reject?.())
            session.on('auth-agent', (_accept, reject) => reject?.())
            session.on('signal', (_accept, reject) => reject?.())
            session.on('shell', (accept, reject) => {
                if (relaying || !grid) {
                    reject?.()
                    return
                }
                relaying = true
                clearTimeout(timeout)
                const channel = accept()
                channel.once('close', () => {
                    controller.abort()
                    client.end()
                })
                void relay(channel, authorized, grid, controller)
            })
        })
    })
    return {
        server,
        close: () => {
            for (const client of clients) client.end()
            return new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()) })
        },
    }
}
