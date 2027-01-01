// External
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, readdir, readlink, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
// Ours
import { Problem } from '../domain/errors'
import { interruptible, type SshTransport } from './ssh-transport'

const programs = ['bin/ollama', 'lib/ollama/llama-server']
const library_root = 'lib/ollama'
const libraries = /^lib(?:ggml(?:-[\w-]+)?|llama[\w-]*|mtmd|gomp|omp|stdc\+\+|gcc_s|cudart|cublas(?:Lt)?|nvJitLink|nvrtc(?:-builtins)?|curand|cufft)\.so(?:\.\d+)*$/
const cuda_directory = /^cuda(?:_v\d+(?:[._-]\d+)*)?$/

interface Bundle {
    root: string
    paths: string[]
    manifest: string
    hash: string
}
let last_bundle: { fingerprint: string; bundle: Bundle } | undefined

/** Hash each physical file once, including libraries reached by name and SONAME. */
async function checksum(path: string, signal: AbortSignal): Promise<string> {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
    return hash.digest('hex')
}

/** Select executable and shared-library entries from the trusted Linux distribution. */
async function local_bundle(signal: AbortSignal): Promise<Bundle> {
    const installed = process.platform === 'linux' && programs.every(path => existsSync(join('/usr/local', path)))
    const configured = process.env.AUTODOCS_SSH_ENGINE_BUNDLE || (installed ? '/usr/local' : undefined)
    if (!configured) throw new Problem(503, 'Set AUTODOCS_SSH_ENGINE_BUNDLE to an extracted Linux inference bundle')
    try {
        const root = await realpath(configured)
        for (const directory of ['bin', 'lib', library_root]) {
            if (!(await lstat(join(root, directory))).isDirectory()) throw new Error('Invalid runtime directory')
        }
        const selected = new Set(programs)
        for (const entry of await readdir(join(root, library_root), { withFileTypes: true })) {
            if (libraries.test(entry.name)) selected.add(library_root + '/' + entry.name)
            if (!entry.isDirectory() || !cuda_directory.test(entry.name)) continue
            const directory = library_root + '/' + entry.name
            for (const name of await readdir(join(root, directory))) {
                if (libraries.test(name)) selected.add(directory + '/' + name)
            }
        }
        const paths = [...selected].sort()
        const inventory = [root]
        const sources = new Map<string, string>()
        for (const path of paths) {
            signal.throwIfAborted()
            const local = join(root, path)
            const info = await lstat(local, { bigint: true })
            const link = info.isSymbolicLink() ? await readlink(local) : ''
            if (programs.includes(path) && (!info.isFile() || (info.mode & 0o100n) === 0n)) throw new Error('Missing executable')
            if (link && (!libraries.test(link) || !selected.has(dirname(path) + '/' + link))) throw new Error('Invalid library link')
            if (!info.isFile() && !link) throw new Error('Invalid runtime file')
            sources.set(path, await realpath(local))
            inventory.push([path, info.dev, info.ino, info.size, info.mode, info.mtimeNs, info.ctimeNs, link].join('\0'))
        }
        const fingerprint = inventory.join('\n')
        if (last_bundle?.fingerprint === fingerprint) return last_bundle.bundle

        const hashes = new Map<string, string>()
        const lines: string[] = []
        for (const [path, source] of sources) {
            const digest = hashes.get(source) ?? await checksum(source, signal)
            hashes.set(source, digest)
            lines.push(digest + '  ' + path + '\n')
        }
        const manifest = lines.join('')
        const hash = createHash('sha256').update(manifest).digest('hex')
        const bundle = { root, paths, manifest, hash }
        last_bundle = { fingerprint, bundle }
        return bundle
    } catch (error) {
        signal.throwIfAborted()
        if (error instanceof Error && !('code' in error)) throw new Problem(503, error.message + ' in the SSH inference bundle')
        throw new Problem(503, 'Could not read the Linux inference bundle. Check bin/ollama and lib/ollama/llama-server')
    }
}

const cache_script = `
set -eu
umask 077
hash=$1
if [ -n "$2" ]; then
    cache="$2/autodocs-ssh-engines"
else
    case "$HOME" in /*) ;; *) exit 1 ;; esac
    cache="$HOME/.cache/autodocs/ssh-engines"
fi
target="$cache/$hash"
private_cache() {
    [ ! -L "$cache" ] && [ -d "$cache" ] && [ "$(stat -c '%u:%a' -- "$cache")" = "$(id -u):700" ]
}
verified() {
    private_cache && [ ! -L "$target" ] && [ -d "$target" ] &&
    [ "$(cat "$target/.verified" 2>/dev/null)" = "$hash" ] &&
    [ -x "$target/bin/ollama" ] && [ -x "$target/lib/ollama/llama-server" ]
}
`

const cache_probe = cache_script + `if verified; then printf '%s\\n' "$target"; fi`

const upload_script = cache_script + `
mkdir -p -- "$cache"
private_cache
if verified; then
    cat >/dev/null
    printf '%s\\n' "$target"
    exit 0
fi
stage=$(mktemp -d -- "$cache/.stage-$hash.XXXXXXXX")
trap 'if [ -n "$stage" ]; then rm -rf -- "$stage"; fi' EXIT
trap 'exit 1' HUP INT TERM
tar -xf - --no-same-owner --no-same-permissions -C "$stage"
(
    cd "$stage"
    find bin lib -type l -exec sh -c 'for path do
        link=$(readlink -- "$path") || exit 1
        case "$link" in ""|.|..|*/*) exit 1 ;; esac
    done' sh {} +
    printf '%s' "$3" | sha256sum --strict --check --status
    [ -x bin/ollama ] && [ -x lib/ollama/llama-server ]
)
printf '%s\\n' "$hash" > "$stage/.verified"
# A simultaneous upload may have already published the same verified version.
if mv -T -- "$stage" "$target" 2>/dev/null; then stage=''; else verified; fi
printf '%s\\n' "$target"
`

/** Reject banners or malformed paths before the caller passes the path to another remote command. */
function verified_path(output: string, hash: string, override: string): string {
    const path = output.replace(/\n$/, '')
    const expected = override + '/autodocs-ssh-engines/' + hash
    if (!path.startsWith('/') || /[\x00-\x1f\x7f]/.test(path) || Buffer.byteLength(path) >= 1000 ||
        !(override ? path === expected : path.endsWith('/.cache/autodocs/ssh-engines/' + hash))) {
        throw new Problem(502, 'The SSH host returned an invalid inference cache path')
    }
    return path
}

/** Return the absolute path of a verified runtime in the SSH account's cache. */
export async function stage_ssh_bundle(transport: SshTransport, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const remote_root = process.env.AUTODOCS_SSH_REMOTE_TMPDIR ?? ''
    if (remote_root && (!remote_root.startsWith('/') || /[\x00-\x1f\x7f]/.test(remote_root) || Buffer.byteLength(remote_root) > 800)) {
        throw new Problem(503, 'AUTODOCS_SSH_REMOTE_TMPDIR must be an absolute path on the SSH host')
    }
    const override = remote_root.replace(/\/+$/, '') || (remote_root ? '/' : '')
    const bundle = await local_bundle(signal)
    const probe = transport.command(cache_probe, [bundle.hash, override])
    probe.process.stdin?.end()
    try {
        if (await interruptible(probe.done, signal) !== 0) throw new Problem(502, 'Could not check the SSH inference runtime cache')
        const output = probe.output()
        if (output) return verified_path(output, bundle.hash, override)
    } finally {
        if (probe.running()) probe.process.kill()
    }

    const remote = transport.command(upload_script, [bundle.hash, override, bundle.manifest])
    const archive = spawn('tar', ['-cf', '-', '--no-recursion', '-C', bundle.root, '--', ...bundle.paths], { stdio: ['ignore', 'pipe', 'ignore'] })
    const archive_done = new Promise<number>(resolve => {
        archive.once('error', () => resolve(-1))
        archive.once('close', code => resolve(code ?? -1))
    })
    try {
        const input = remote.process.stdin
        if (!input) throw new Problem(502, 'The SSH runtime upload could not open a stream')
        const [, archive_code, remote_code] = await interruptible(Promise.all([
            pipeline(archive.stdout, input, { signal }), archive_done, remote.done,
        ]), signal)
        if (archive_code !== 0 || remote_code !== 0) throw new Problem(502, 'Could not upload and verify the SSH inference runtime')
        return verified_path(remote.output(), bundle.hash, override)
    } catch (error) {
        signal.throwIfAborted()
        if (error instanceof Problem) throw error
        throw new Problem(502, 'Could not stream the SSH inference runtime')
    } finally {
        if (archive.exitCode === null && archive.signalCode === null) archive.kill()
        if (remote.running()) remote.process.kill()
    }
}
