// Ours
import type { Recording, Step } from '../../../shared-types/records'
import { uuid } from '../errors'
import { plain } from '../privacy'

interface ContextMark { exit?: number; cwd?: string; file?: string;diff?:string }
const interruption = /^(?:Capture paused|Private interval started|Recording ended while (?:paused|private))$/
const prompt = /^(?:(?:\S+@\S+|~|\/\S*|\([^)]+\)|\w+:\S+|\[[^\]\n]+\])\s*)?[$#%❯>]\s+(.+)$/u
export const recording_exit = /^Recording shell exit status -?\d{1,10}$/

/** Rust's explicit context marker records a prior command status and current working directory. */
export function context_mark(label: string): ContextMark | undefined {
    if(label.startsWith('Edit file ')){
        try{
            const value=JSON.parse(label.slice(10))
            if(typeof value?.path==='string'&&value.path&&typeof value.diff==='string')
                return {file:value.path,diff:value.diff}
        }catch{return}
        return
    }
    const result: ContextMark = {}
    for (const piece of label.split(/ \| (?=Exit status -?\d{1,10}(?: \| |$)|Directory |File )/)) {
        const status = /^Exit status (-?\d{1,10})$/.exec(piece)
        if (status && result.exit === undefined) result.exit = Number(status[1])
        else if (piece.startsWith('Directory ') && result.cwd === undefined) result.cwd = piece.slice(10)
        else if (piece.startsWith('File ') && result.file === undefined) result.file = piece.slice(5)
        else return
    }
    return result
}

/** Recover commands from prompts without inventing statuses for unobserved completions. */
export function extract(recording: Recording): Step[] {
    const steps: Step[] = []
    let line = '', line_at = 0, cwd: string | undefined, current: Step | undefined, output: string[] = []
    const close = (at: number): void => {
        if (!current) return
        current.end = at
        current.output = output.join('')
        output = []
        current = undefined
    }
    const open = (at: number, command: string): Step => {
        const step = { id: uuid(), start: at, end: recording.duration, command, output: '', exit: null, cwd }
        steps.push(step)
        return step
    }
    const consume = (): void => {
        const visible = plain(line)
        const match = prompt.exec(visible)
        if (match) {
            close(line_at)
            current = open(line_at, match[1])
        } else {
            if (!current && visible) current = open(line_at, '')
            if (current) output.push(line)
        }
        line = ''
    }
    for (const [at, type, data] of recording.frames) {
        if (type === 'x' || type === 'm' && recording_exit.test(data)) {
            if (line) consume()
            close(at)
            continue
        }
        if (type === 'm') {
            const context = context_mark(data)
            if (!context && !interruption.test(data)) continue
            if (line) consume()
            if (!context) {
                if (current) current.state = 'interrupted'
                close(at)
                cwd = undefined
                continue
            }
            if (context.file) {
                const file = open(at, '')
                file.end = at
                file.path = context.file
                file.diff = context.diff
                file.inside = current?.id
            }
            if (context.exit !== undefined) {
                if (current?.command) current.exit = context.exit
                close(at)
            }
            if (context.cwd) cwd = context.cwd
            continue
        }
        if (type !== 'o') continue
        for (const match of data.matchAll(/[^\n]*\n|[^\n]+$/g)) {
            if (!line) line_at = at
            line += match[0]
            if (match[0].endsWith('\n') || line.length >= 262_144) consume()
        }
    }
    if (line) consume()
    close(recording.duration)
    return steps
}
