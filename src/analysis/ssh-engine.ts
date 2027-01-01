import { isAbsolute } from 'node:path'
import { Problem, requireThat } from '../domain/errors'
import type { SshConfig } from '../../shared-types/models'
import { stage_ssh_bundle } from './ssh-bundle'
import { interruptible, type Child, type SshTransport, wait_ssh } from './ssh-transport'

const hardware_script = `
    LC_ALL=C nvidia-smi --query-gpu=name,compute_cap --format=csv,noheader 2>/dev/null ||
        LC_ALL=C nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null || exit 31
`

const engine_probe = `
    if [ -n "$1" ]; then [ -x "$1" ]; else command -v "$2" >/dev/null 2>&1; fi
`

const engine_script = String.raw`
    set -eu
    umask 077
    engine=$1 binary=$2 bundle=$3 model=$4 gguf=$5 temporary_root=$6 cpu=$7
    command -v python3 >/dev/null 2>&1 || exit 33
    work=$(mktemp -d -- "${'${temporary_root:-${TMPDIR:-/tmp}}'}/autodocs-inference.XXXXXXXX") || exit 36
    engine_pid= preparer= watcher=
    cleanup() {
        trap - EXIT HUP INT TERM
        for child in "$preparer" "$engine_pid" "$watcher"; do
            if [ -n "$child" ]; then kill "$child" 2>/dev/null || :; fi
        done
        for child in "$preparer" "$engine_pid" "$watcher"; do
            if [ -n "$child" ]; then wait "$child" 2>/dev/null || :; fi
        done
        rm -rf -- "$work"
    }
    trap cleanup EXIT
    trap 'exit 143' HUP INT TERM
    # SSH channel EOF ends the lease, including while a download is in progress.
    parent=$$
    exec 3<&0
    ( while IFS= read -r line; do :; done; kill -TERM "$parent" 2>/dev/null || : ) <&3 &
    watcher=$!
    exec 3<&-
    if [ -n "$bundle" ]; then
        export LD_LIBRARY_PATH="$bundle/lib/ollama:$bundle/lib/ollama/cuda_v11:$bundle/lib/ollama/cuda_v12:$bundle/lib/ollama/cuda_v13${'${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}'}"
    fi
    port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])') || exit 33
    if [ "$engine" = ollama ]; then
        mkdir "$work/models"
        if [ "$cpu" = yes ]; then export CUDA_VISIBLE_DEVICES=-1; fi
        HOME="$work" XDG_CACHE_HOME="$work/cache" OLLAMA_HOST=127.0.0.1:$port OLLAMA_MODELS="$work/models" "$binary" serve >"$work/engine.log" 2>&1 &
        engine_pid=$!
    else
        command -v curl >/dev/null 2>&1 || exit 33
        curl -q --fail --silent --location --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 1800 \
            --max-filesize 68719476736 --output "$work/model.gguf" -- "$gguf" >"$work/curl.log" 2>&1 &
        preparer=$!
        code=0; wait "$preparer" || code=$?
        preparer=
        [ "$code" -eq 0 ] || exit 34
        layers=999
        if [ "$cpu" = yes ]; then layers=0; fi
        set -- --parallel 1
        if "$binary" --help 2>&1 | grep -q -- '--slot-save-path'; then
            mkdir -m 700 "$work/slots" || exit 36
            set -- "$@" --slot-save-path "$work/slots/"
        fi
        HOME="$work" XDG_CACHE_HOME="$work/cache" "$binary" "$@" --host 127.0.0.1 --port "$port" --model "$work/model.gguf" --alias "$model" --n-gpu-layers "$layers" \
            --ctx-size 8192 --threads 2 --threads-batch 2 >"$work/engine.log" 2>&1 &
        engine_pid=$!
    fi
    # Verify the engine owns the listening socket before sending prompts to it.
    python3 - "$engine_pid" "$port" <<'PY' &
import os, sys, time
pid, port = int(sys.argv[1]), int(sys.argv[2])
key = f'0100007F:{port:04X}'
for _ in range(1200):
    folder = f'/proc/{pid}/fd'
    try:
        sockets = set()
        for name in os.listdir(folder):
            try: sockets.add(os.readlink(f'{folder}/{name}'))
            except FileNotFoundError: pass
        with open('/proc/net/tcp') as table:
            for row in table:
                fields = row.split()
                if fields[1] == key and fields[3] == '0A' and f'socket:[{fields[9]}]' in sockets:
                    sys.exit(0)
    except (FileNotFoundError, ProcessLookupError):
        sys.exit(1)
    time.sleep(0.25)
sys.exit(1)
PY
    preparer=$!
    code=0; wait "$preparer" || code=$?
    preparer=
    [ "$code" -eq 0 ] || exit 35
    printf 'PORT %s\n' "$port"
    code=0; wait "$engine_pid" || code=$?
    engine_pid=
    exit "$code"
`

interface Hardware { name: string; legacyCuda: boolean }
interface Runtime { binary: string; bundle: string }
export interface SshEndpoint { url: string; child?: Child }

function safe_remote_path(value: string | undefined, name: string): string {
    if (!value) return ''
    requireThat(isAbsolute(value) && value.length <= 1024 && !/[\u0000-\u001f]/.test(value), `Set an absolute remote path for ${name}`)
    return value
}

export async function inspect_hardware(transport: SshTransport, signal: AbortSignal): Promise<Hardware> {
    const child = transport.command(hardware_script, [])
    child.process.stdin?.end()
    const code = await interruptible(child.done, AbortSignal.any([signal, AbortSignal.timeout(15000)]))
    requireThat(code === 0, 'No NVIDIA device responded to nvidia-smi on the SSH host', 502)
    const gpus = child.output().trim().split(/\r?\n/).flatMap(row => {
        const match = /^([a-z\d ._+()/-]{2,120})(?:,\s*(\d+\.\d+|\[N\/A\]))?$/i.exec(row.trim())
        return match ? [{ name: match[1], compute: Number(match[2]) }] : []
    })
    requireThat(gpus.length, 'Could not identify an NVIDIA device on the SSH host', 502)
    return { name: [...new Set(gpus.map(gpu => gpu.name))].join(', '),
        legacyCuda: gpus.every(gpu => gpu.compute < 5 || /\bTesla K\d+\b/i.test(gpu.name)) }
}

export async function engine_runtime(transport: SshTransport, engine: SshConfig['engine'], signal: AbortSignal): Promise<Runtime> {
    const command = engine === 'ollama' ? 'ollama' : 'llama-server'
    const env_name = engine === 'ollama' ? 'AUTODOCS_SSH_OLLAMA' : 'AUTODOCS_SSH_LLAMA_SERVER'
    const override = safe_remote_path(process.env[env_name], env_name)
    const child = transport.command(engine_probe, [override, command])
    child.process.stdin?.end()
    if (await interruptible(child.done, AbortSignal.any([signal, AbortSignal.timeout(15000)])) === 0) return { binary: override || command, bundle: '' }
    requireThat(!override, `${command} is missing or not executable at the configured remote path`, 502)
    const bundle = await stage_ssh_bundle(transport, signal)
    return { binary: bundle + (engine === 'ollama' ? '/bin/ollama' : '/lib/ollama/llama-server'), bundle }
}

async function engine_json(url: string, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]), redirect: 'error' })
    if (!response.ok) {
        await response.body?.cancel()
        return undefined
    }
    const reader = response.body?.getReader()
    if (!reader) return undefined
    const decoder = new TextDecoder()
    let text = '', size = 0
    try {
        for (;;) {
            const chunk = await reader.read()
            if (chunk.done) return JSON.parse(text + decoder.decode())
            size += chunk.value.byteLength
            if (size > 1024 * 1024) return undefined
            text += decoder.decode(chunk.value, { stream: true })
        }
    } finally { await reader.cancel().catch(() => undefined) }
}

export async function ollama_ready(url: string, signal: AbortSignal, model?: string): Promise<boolean> {
    try {
        const data = await engine_json(url + '/api/tags', signal) as {models?: Record<string, unknown>[]} | undefined
        if (!Array.isArray(data?.models)) return false
        if (!model) return true
        const tagged = model.slice(model.lastIndexOf('/') + 1).includes(':') ? model : model + ':latest'
        return data.models.some(item => item && (item.name === model || item.name === tagged || item.model === model || item.model === tagged))
    } catch {
        signal.throwIfAborted()
        return false
    }
}

async function remote_port(child: Child, signal: AbortSignal): Promise<number> {
    while (child.running()) {
        const port = /^PORT (\d{1,5})$/m.exec(child.output())?.[1]
        if (port && Number(port) > 0 && Number(port) <= 65535) return Number(port)
        await wait_ssh(250, signal)
    }
    const code = await child.done
    if (code === 33) throw new Problem(502, 'The remote runtime requires Python 3 and curl for GGUF downloads')
    if (code === 34) throw new Problem(502, 'The remote host could not download the GGUF model')
    if (code === 36) throw new Problem(502, 'The remote host could not create a private model directory')
    throw new Problem(502, 'The remote inference engine stopped before opening its port')
}

export async function start_engine(transport: SshTransport, engine: SshConfig['engine'], runtime: Runtime,
    options: {model: string; gguf: string; hardware: Hardware}, signal: AbortSignal): Promise<SshEndpoint> {
    const temporary_root = safe_remote_path(process.env.AUTODOCS_SSH_REMOTE_TMPDIR, 'AUTODOCS_SSH_REMOTE_TMPDIR')
    const child = transport.command(engine_script, [engine, runtime.binary, runtime.bundle, options.model, options.gguf, temporary_root,
        options.hardware.legacyCuda ? 'yes' : 'no'])
    const url = await transport.forward(await remote_port(child, signal), signal)
    if (engine === 'ollama') {
        const health = AbortSignal.any([signal, AbortSignal.timeout(45000)])
        while (!await ollama_ready(url, health)) await wait_ssh(300, health)
        const response = await fetch(url + '/api/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: options.model, stream: false }), redirect: 'error', signal })
        await response.body?.cancel()
        requireThat(response.ok && await ollama_ready(url, signal, options.model), 'Ollama could not pull the requested model on the SSH host', 502)
    } else {
        const health = AbortSignal.any([signal, AbortSignal.timeout(180000)])
        for (;;) {
            try {
                const state = await engine_json(url + '/health', health) as {status?: string} | undefined
                if (state?.status === 'ok') break
            } catch { health.throwIfAborted() }
            requireThat(child.running(), 'llama.cpp stopped while loading the GGUF model', 502)
            await wait_ssh(500, health)
        }
    }
    return { url, child }
}
