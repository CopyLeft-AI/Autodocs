// Ours
import type { Outcome } from '../../../shared-types/records'
import { Problem, requireThat } from '../errors'
import { plain, type Scrubber } from '../privacy'

export const MAX_BYTES = 128 * 1024 * 1024
export const MAX_ROWS = 1_000_000
export const MAX_TIME = 31_536_000

/** Treat foreign metadata as a record only after checking its shape. */
export function record(value: unknown): Record<string, unknown> | undefined {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        return value as Record<string, unknown>
    }
}

/** Parse a JSON value without echoing the potentially sensitive input in an error. */
export function json(source: string): unknown {
    try { return JSON.parse(source) }
    catch { throw new Problem(400, 'The recording contains invalid JSON') }
}

/** Return a valid number supplied in a numeric or legacy decimal field. */
export function number(value: unknown): number | undefined {
    if (typeof value === 'string' && /^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) value = Number(value)
    if (typeof value === 'number' && Number.isFinite(value)) return value
}

/** Read a bounded recording offset. */
export function time(value: unknown): number | undefined {
    const offset = number(value)
    if (offset !== undefined && offset >= 0 && offset < MAX_TIME) return offset
}

/** Use the same annotation bounds in JSONL and archived reviews. */
export function review_range(row: Record<string, unknown>, duration: number): {start: number; end: number} | undefined {
    const start = time(row.start), end = time(row.end)
    if (start !== undefined && end !== undefined && start <= end && end <= duration + 1e-8) return { start, end }
}

/** Keep free text and its formatting while scrubbing sensitive strings. */
export function text(value: unknown, mask: Scrubber, limit = 50_000): string {
    return typeof value === 'string' ? mask.text(value.replaceAll('\0', '')).slice(0, limit) : ''
}

/** Preserve terminal colors unless ANSI obscures text that must be scrubbed. */
export function terminal_text(value: unknown, mask: Scrubber): string {
    if (typeof value !== 'string') return ''
    const clean = mask.text(value)
    const visible = plain(clean)
    return visible !== clean && mask.text(visible) !== visible ? '[PRIVATE]\r\n' : clean
}

/** Keep foreign IDs exact whenever they are safe to store. */
export function identifier(value: unknown): string {
    if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value)
    return typeof value === 'string' && value.length <= 1024 && !/[\x00-\x1f\x7f]/.test(value) ? value : ''
}

/** Read an external ID without allowing it to serve as an application identity. */
export function source_id(value: unknown, mask: Scrubber): string {
    const id = identifier(value)
    return id ? mask.text(id) : ''
}

/** Validate a public-facing label color before it reaches CSS. */
export function color(value: unknown): string | undefined {
    return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value) ? value : undefined
}

/** Normalize result labels while preserving the explicit unknown state. */
export function outcome(value: unknown): Outcome {
    return value === 'success' || value === 'partial' || value === 'failure' ? value : 'unknown'
}

/** Check byte size at the format boundary before allocating parser structures. */
export function bounded(source: string): void {
    requireThat(source.length && Buffer.byteLength(source) <= MAX_BYTES, 'Choose a nonempty recording up to 128 MiB')
}

/** Read a short, bounded list of strings from optional metadata. */
export function strings(value: unknown, mask: Scrubber, limit = 200): string[] {
    return Array.isArray(value) ? value.slice(0, limit).flatMap(item => typeof item === 'string' ? [text(item, mask)] : []) : []
}
