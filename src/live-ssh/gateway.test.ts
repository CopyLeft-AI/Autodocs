import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { endpoint } from './api'
import { create_gateway } from './gateway'
import { load_host_key, public_host_key } from './host-key'

test('OpenSSH guest joins one control room and disconnects on revocation', async () => {
    const scratch = process.env.AUTODOCS_GATEWAY_TEST_SCRATCH || tmpdir()
    const directory = mkdtempSync(join(scratch, 'openssh-'))
    const known_hosts = join(directory, 'known_hosts')
    const private_file = join(directory, 'host_ed25519')
    const key = load_host_key(private_file)
    expect(load_host_key(private_file).equals(key)).toBe(true)
    const control = randomBytes(32).toString('base64url'), watch = randomBytes(32).toString('base64url')
    let revoked = false, stopped = false, guest_input = ''
    const marker = 'owner saw the guest'
    const api = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(req) {
            const url = new URL(req.url)
            const invitation = /\/api\/join\/([^/]+)(\/input)?$/.exec(url.pathname)
            if (!invitation || (invitation[1] !== control && invitation[1] !== watch) || revoked) return new Response(null, { status: 410 })
            if (req.method === 'POST' && invitation[2] && invitation[1] === control) {
                const { data } = await req.json() as {data: string}
                guest_input += data
                return new Response(null, { status: 202 })
            }
            const from = Number(url.searchParams.get('offset')) || 0
            const frames = from === 0 ? [[0, 'r', '90x30'], [0, 'o', 'shared prompt> ']] : from === 1 && stopped ? [[1, 'o', 'owner exited']] :
                from === 1 && guest_input.includes('\r') ? [[1, 'o', marker]] : []
            return Response.json({ active: !stopped, control: !stopped && invitation[1] === control, ended: stopped && !frames.length,
                width: 90, height: 30, frames, offset: from + Number(frames.length > 0) })
        },
    })
    const gateway = create_gateway({ api: endpoint(String(api.url)), key })
    gateway.server.listen(0, '127.0.0.1')
    await once(gateway.server, 'listening')
    const address = gateway.server.address()
    if (!address || typeof address === 'string') throw new Error('Gateway did not bind a TCP address')
    writeFileSync(known_hosts, `[127.0.0.1]:${address.port} ${public_host_key(key).key}\n`, { mode: 0o600 })
    const args = ['ssh', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', `UserKnownHostsFile=${known_hosts}`, '-o', 'GlobalKnownHostsFile=/dev/null', '-p', String(address.port)]
    const children: { kill(): void }[] = []
    function openssh(arguments_: string[]) {
        const child = Bun.spawn([...args, ...arguments_], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
        children.push(child)
        return child
    }

    try {
        expect(await openssh(['-tt', watch + '@127.0.0.1']).exited).not.toBe(0)
        expect(await openssh(['-tt', control + '@127.0.0.1', 'echo prohibited']).exited).not.toBe(0)
        expect(await openssh(['-W', '127.0.0.1:42', control + '@127.0.0.1']).exited).not.toBe(0)
        expect(guest_input).toBe('')

        const guest = openssh(['-tt', control + '@127.0.0.1'])
        const output = guest.stdout.pipeThrough(new TextDecoderStream()).getReader()
        expect(await wait_for(output, 'shared prompt> ')).toContain('\x1b[8;30;90t')
        guest.stdin.write('café\u0003\r')
        await guest.stdin.flush()
        await wait_for(output, marker)
        expect(guest_input).toBe('café\u0003\r')
        revoked = true
        expect(await guest.exited).not.toBe(0)
        await output.cancel()

        revoked = false
        guest_input = ''
        const final_guest = openssh(['-tt', control + '@127.0.0.1'])
        const final_output = final_guest.stdout.pipeThrough(new TextDecoderStream()).getReader()
        await wait_for(final_output, 'shared prompt> ')
        stopped = true
        await wait_for(final_output, 'owner exited')
        expect(await final_guest.exited).toBe(0)
        await final_output.cancel()
    } finally {
        for (const child of children) child.kill()
        await gateway.close()
        await api.stop(true)
        unlinkSync(known_hosts)
        unlinkSync(private_file)
        rmdirSync(directory)
    }
}, 15000)

async function wait_for(output: ReadableStreamDefaultReader<string>, text: string): Promise<string> {
    let visible = ''
    while (!visible.includes(text)) {
        const chunk = await output.read()
        if (chunk.done) throw new Error('OpenSSH channel ended before the expected terminal output')
        visible += chunk.value
    }
    return visible
}
