// Ours
import type { Frame } from '../../../shared-types/records'
import { requireThat } from '../errors'
import { MAX_ROWS, number, time } from './fields'

interface Element { name: string; attributes: Record<string, string>; parts: (Element | string)[] }
export interface LegacyXml { rows: Record<string, unknown>[]; frames: Frame[]; width?: number; height?: number; timestamp?: number; title?: string }

/** Decode XML entities without looking up declarations or external resources. */
function entities(value: string): string {
    const named = new Map([['lt', '<'], ['gt', '>'], ['amp', '&'], ['quot', '"'], ['apos', "'"]])
    return value.replace(/&(#(?:x[\da-f]+|\d+)|lt|gt|amp|quot|apos);/gi, (whole, name: string) => {
        if (name[0] !== '#') return named.get(name) ?? whole
        const code = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1))
        return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd'
    })
}

/** Parse the restricted legacy XML vocabulary. Declarations with entities are forbidden. */
function elements(source: string): Element {
    const root: Element = { name: '', attributes: {}, parts: [] }
    const stack = [root]
    let cursor = 0, count = 0
    const chunks = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?xml\s+[^?]*\?>|<\/?[a-z_][\w:.-]*(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+/gi
    for (const match of source.matchAll(chunks)) {
        requireThat(match.index === cursor, 'Invalid legacy XML')
        cursor += match[0].length
        const piece = match[0]
        if (piece.startsWith('<!--') || piece.startsWith('<?')) continue
        const parent = stack.at(-1)!
        if (piece.startsWith('<![CDATA[')) parent.parts.push(piece.slice(9, -3))
        else if (piece.startsWith('</')) {
            requireThat(stack.length > 1 && parent.name === piece.slice(2, -1).trim().toLowerCase(), 'Invalid legacy XML nesting')
            stack.pop()
        } else if (piece.startsWith('<')) {
            const name = /^<([\w:.-]+)/.exec(piece)![1].toLowerCase()
            const attributes: Record<string, string> = Object.create(null)
            for (const attr of piece.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
                attributes[attr[1].toLowerCase()] = entities(attr[2] ?? attr[3])
            }
            const element = { name, attributes, parts: [] }
            parent.parts.push(element)
            requireThat(++count <= MAX_ROWS && stack.length <= 64, 'Legacy XML exceeds import limits')
            if (!piece.endsWith('/>')) stack.push(element)
        } else parent.parts.push(entities(piece))
    }
    requireThat(cursor === source.length && stack.length === 1, 'Invalid legacy XML')
    return root
}

/** Concatenate text in one XML field without reinterpreting it as markup. */
function content(element: Element): string {
    return element.parts.map(part => typeof part === 'string' ? part : content(part)).join('')
}

/** Recover event ranges and original timed output chunks wherever the legacy XML has them. */
export function legacy_xml(source: string): LegacyXml {
    const root = elements(source)
    const result: LegacyXml = { rows: [], frames: [] }
    const walk = (element: Element, owner?: Record<string, unknown>): void => {
        const attrs = element.attributes
        if (element.name === 'recording') {
            result.width = number(attrs.width)
            result.height = number(attrs.height)
            result.timestamp = number(attrs.timestamp)
            result.title = attrs.title
        }
        if (element.name === 'event') {
            owner = { id: attrs.id, start: number(attrs.start ?? attrs.timestamp), end: number(attrs.end), depth: number(attrs.depth), parent: attrs.parent, exit: number(attrs.exit) }
            result.rows.push(owner)
        }
        if (element.name === 'command' || element.name === 'input' || element.name === 'user_input' ||
            element.name === 'system_output' || element.name === 'output' || element.name === 'summary' ||
            element.name === 'label' || element.name === 'annotation' || element.name === 'depth') {
            const body = content(element).replaceAll('\\u001b', '\x1b')
            const at = time(attrs.timestamp ?? attrs.t ?? attrs.start)
            const is_input = element.name === 'input' || element.name === 'user_input'
            const is_output = element.name === 'system_output' || element.name === 'output'
            if (at !== undefined && (is_output || is_input)) result.frames.push([at, is_output ? 'o' : 'i', body])
            if (owner) {
                if (element.name === 'command' || (is_input && at === undefined)) owner.command = String(owner.command ?? '') + body
                if (is_output) owner.output = String(owner.output ?? '') + body
                if (element.name === 'depth') owner.depth = number(body)
                if (['annotation', 'summary', 'label'].includes(element.name) && body.trim()) owner.summary = body.trim()
                if (at !== undefined) {
                    owner.start = Math.min(number(owner.start) ?? at, at)
                    owner.end = Math.max(number(owner.end) ?? at, at)
                }
            }
            return
        }
        for (const part of element.parts) if (typeof part !== 'string') walk(part, owner)
    }
    walk(root)
    return result
}
