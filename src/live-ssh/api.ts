import { isIP } from 'node:net'
import { Problem, requireThat } from '../domain/errors'

export type OutputFrame = { kind: 'output'; text: string } | { kind: 'resize'; cols: number; rows: number }

export interface JoinFeed {
    rawScreen?: boolean
    screenOffset?: number
    screenReset?: boolean
    active: boolean
    control: boolean
    ended: boolean
    offset: number
    width: number
    height: number
    frames: OutputFrame[]
}

/** The gateway accepts only canonical 32-byte invitation capabilities. */
export function valid_invite(key: string): boolean {
    return /^[\w-]{43}$/.test(key) && Buffer.from(key, 'base64url').toString('base64url') === key
}

export function endpoint(value: string): URL {
    let url: URL
    try { url = new URL(value) }
    catch { throw new Problem(400, 'Set a loopback HTTP or HTTPS AutoDocs address for the SSH gateway') }
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const loopback = host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'))
    requireThat(!url.username && !url.password && !url.hash && !url.search && url.pathname === '/' &&
        (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)),
    'Set a loopback HTTP or HTTPS AutoDocs address for the SSH gateway')
    return url
}

function dimension(value: unknown, max: number): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
}

async function parse_feed(response: Response): Promise<unknown> {
    const reader = response.body?.getReader()
    requireThat(reader, 'Empty live terminal feed', 502)
    const decoder = new TextDecoder()
    let content = '', bytes = 0
    try {
        for (;;) {
            const chunk = await reader.read()
            if (chunk.done) return JSON.parse(content + decoder.decode())
            bytes += chunk.value.byteLength
            requireThat(bytes <= 4 * 1024 * 1024, 'Live terminal packet is too large', 502)
            content += decoder.decode(chunk.value, { stream: true })
        }
    } finally { await reader.cancel().catch(() => undefined) }
}

function frame(value: unknown): OutputFrame[] {
    if (!Array.isArray(value) || typeof value[2] !== 'string') return []
    if (value[1] === 'o') return [{ kind: 'output', text: value[2] }]
    if (value[1] !== 'r') return []
    const size = /^(\d{1,4})x(\d{1,3})$/.exec(value[2])
    if (!size) return []
    const cols = Number(size[1]), rows = Number(size[2])
    return dimension(cols, 1000) && dimension(rows, 500) ? [{ kind: 'resize', cols, rows }] : []
}

/** The normal AutoDocs live capability API authorizes reads and every input write. */
export class LiveJoin {
    private readonly url: URL

    constructor(base: URL, key: string) {
        requireThat(valid_invite(key), 'Invalid live terminal invitation')
        this.url = new URL('/api/join/' + key, base)
    }

    async feed(offset: number, signal: AbortSignal, screenAfter = 0): Promise<JoinFeed> {
        const url = new URL(this.url)
        url.searchParams.set('offset', String(offset))
        url.searchParams.set('screenAfter', String(screenAfter))
        url.searchParams.set('limit', '1')
        const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]), redirect: 'error' })
        if (!response.ok) {
            await response.body?.cancel()
            throw new Problem(response.status, 'Live terminal invitation is no longer available')
        }
        const data = await parse_feed(response) as Partial<JoinFeed> | null
        requireThat(data && typeof data.active === 'boolean' && typeof data.control === 'boolean' && typeof data.ended === 'boolean' && Array.isArray(data.frames) &&
            dimension(data.width, 1000) && dimension(data.height, 500) && typeof data.offset === 'number' &&
            Number.isSafeInteger(data.offset) && data.offset >= offset, 'Live terminal returned an invalid feed', 502)
        if (data.rawScreen) {
            const cursor = data.screenOffset
            requireThat(typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0 &&
                (data.screenReset || cursor >= screenAfter), 'Invalid shared screen cursor', 502)
            return { active: data.active, control: data.control, ended: data.ended, width: data.width, height: data.height, offset: data.offset,
                rawScreen: true, screenOffset: cursor, screenReset: data.screenReset === true,
                frames: data.screenReset || cursor > screenAfter ? data.frames.flatMap(frame) : [] }
        }
        return { active: data.active, control: data.control, ended: data.ended, width: data.width, height: data.height, offset: data.offset,
            frames: data.offset > offset ? data.frames.flatMap(frame) : [] }
    }

    async input(data: string, signal: AbortSignal): Promise<void> {
        const url = new URL(this.url)
        url.pathname += '/input'
        const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ data }), signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]), redirect: 'error' })
        await response.body?.cancel()
        requireThat(response.status === 202, 'The live terminal is no longer accepting input', response.status)
    }
}
