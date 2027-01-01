import { constants, closeSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { utils } from 'ssh2'
import { requireThat } from '../domain/errors'

export function load_host_key(path: string): Buffer {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    try {
        return read_host_key(path)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const temporary = path + '.' + randomBytes(12).toString('hex')
    const key = utils.generateKeyPairSync('ed25519')
    writeFileSync(temporary, key.private, { flag: 'wx', mode: 0o600 })
    try {
        // Publish the whole key atomically and leave an existing identity untouched.
        linkSync(temporary, path)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    } finally { unlinkSync(temporary) }
    return read_host_key(path)
}

function read_host_key(path: string): Buffer {
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
        const stat = fstatSync(file)
        requireThat(stat.isFile() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.() &&
            stat.size > 0 && stat.size <= 16 * 1024, 'The SSH gateway host key must be a private regular file owned by the service')
        return readFileSync(file)
    } finally { closeSync(file) }
}

export function public_host_key(private_key: Buffer): { key: string; fingerprint: string } {
    const parsed = utils.parseKey(private_key)
    requireThat(!(parsed instanceof Error) && !Array.isArray(parsed), 'Could not load the SSH gateway host key')
    const key = parsed.getPublicSSH()
    const fingerprint = createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
    return { key: parsed.type + ' ' + key.toString('base64'), fingerprint: 'SHA256:' + fingerprint }
}
