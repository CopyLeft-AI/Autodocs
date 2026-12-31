// External
import { describe, expect, it } from 'bun:test'
// Ours
import { readCast, writeCast } from '../domain/cast'
import { decode } from '../domain/interchange'
import { Scrubber } from '../domain/privacy'

/** Encode the single-header recording format used by asciicast v2 and v3. */
function cast(header: object, ...events: unknown[]): string {
    return [header, ...events].map(item => JSON.stringify(item)).join('\n')
}

const v2 = { version: 2, width: 96, height: 28 }
const colored = '\x1b[38;2;12;23;34mactual output\x1b[0m\r\n'

describe('asciicast import', () => {
    it('normalizes v1 intervals, v2 timestamps and v3 intervals', () => {
        expect(readCast(JSON.stringify({ version: 1, width: 96, height: 28, stdout: [[0.25, colored], [0.5, 'next']] }, null, 2))
            .recording.frames).toEqual([[0.25, 'o', colored], [0.75, 'o', 'next']])
        expect(readCast(cast(v2, [0.25, 'o', colored], [0.5, 'o', 'next'])).recording.frames)
            .toEqual([[0.25, 'o', colored], [0.5, 'o', 'next']])
        const theme = { fg: '#eeeeee', bg: '#111111', palette: '#000000:#111111:#222222:#333333:#444444:#555555:#666666:#777777' }
        const input = cast({ version: 3, term: { cols: 96, rows: 28, theme }, idle_time_limit: 2 }, [0.25, 'o', colored]) +
            '\n# comment\n[0.5,"new-code",{}]\n[0.25,"r","120x32"]\n[0.5,"x","4"]'
        const result = readCast(input)
        expect(result.recording.frames).toEqual([[0.25, 'o', colored], [1, 'r', '120x32'], [1.5, 'x', '4']])
        expect(result.warnings).toContain('Skipped 1 unrecognized terminal events')
        const exported = readCast(writeCast(result.recording, 'Palette')).recording
        expect(exported.frames).toEqual(result.recording.frames)
        expect(exported.theme).toEqual(theme)
        expect(exported.idleTimeLimit).toBe(2)
    })

    it('accepts a live header and refuses malformed resize or reversed times', () => {
        expect(readCast(cast(v2)).recording.frames).toEqual([])
        expect(() => readCast(cast(v2, [0, 'r', '80x24x7']))).toThrow('Invalid terminal dimensions')
        expect(() => readCast(cast(v2, [2, 'o', 'late'], [1, 'o', 'early']))).toThrow('ascending recording times')
    })

    it('links recorded working directories, file marks, command status and capture interruptions', () => {
        const result = readCast(cast(v2, [0, 'm', 'Exit status 0 | Directory /project'], [0.25, 'o', '$ run\r\n'],
            [0.5, 'o', colored], [0.75, 'm', 'File /project/app.conf'], [1, 'm', 'Exit status 7 | Directory /different'],
            [1.5, 'o', '$ next\r\n'], [2, 'm', 'Capture paused'], [3, 'm', 'Capture resumed'], [4, 'x', '5']))
        const [run, file, next] = result.steps
        expect(run).toMatchObject({ command: 'run', exit: 7, cwd: '/project', end: 1, output: colored })
        expect(file).toMatchObject({ path: '/project/app.conf', inside: run.id })
        expect(next).toMatchObject({ command: 'next', exit: null, cwd: '/different', end: 2, state: 'interrupted' })
        expect(result.notes.map(note => note.kind)).toEqual(['interruption', 'interruption', 'session-exit'])
    })

    it('removes keyboard input and scrubs output split by metadata or ANSI codes', () => {
        const result = readCast(cast(v2, [0, 'i', 'private keystroke'], [1, 'o', 'inside-\x1b[31m'],
            [1.5, 'm', 'Pause for context'], [2, 'o', 'secret\x1b[0m\n'], [3, 'o', colored]), new Scrubber(['inside-secret']))
        expect(result.recording.frames).toEqual([[1, 'o', '[PRIVATE]\r\n'], [1.5, 'm', 'Pause for context'], [3, 'o', colored]])
    })

    it('never moves remaining output from a later frame into an earlier scrubbed frame', () => {
        const source = cast(v2, [1, 'o', 'Prefix removable-credential '], [2, 'o', 'Unmarked private text\r\n'])
        const result = readCast(source, new Scrubber(['removable-credential']))
        expect(result.recording.frames).toEqual([[1, 'o', '[PRIVATE]\r\n']])
    })
})

describe('recording annotations', () => {
    it('reads nested milliseconds and legacy group IDs then exports playable annotations', () => {
        const raw = cast({ ...v2, librecode_annotations: { note: 'librecode annotations', version: 1, layers: [
            { id: 'hero-track', title: 'Goals', color: '#123456', annotations: [
                { group: 'g-parent', beginning: 500, end: 2000, text: 'Install package', kind: 'goal' },
                { group: 'g-child', parent: 'g-parent', beginning: 1800, end: 1200, text: 'Verify package',
                    result: 'success', provenance: { origin: 'model', author: 'Imported source', model: 'Analysis 1', editedBy: 'Past editor' } },
            ] },
        ] } }, [2, 'o', colored])
        const first = readCast(raw)
        const next = readCast(writeCast(first.recording, 'Title', first.notes, first.layers))
        expect(next.layers.find(track => track.name === 'Goals')).toMatchObject({ color: '#123456', sourceId: 'hero-track' })
        expect(next.notes[0]).toMatchObject({ start: 0.5, end: 2, sourceId: 'g-parent' })
        expect(next.notes[1]).toMatchObject({ start: 1.2, end: 1.8, sourceId: 'g-child', parent: next.notes[0].id,
            status: 'pending', author: 'Imported source', model: 'Analysis 1', editor: 'Past editor', result: 'success' })
    })

    it('reads flat second-based timelines and retains marker notes once on round trip', () => {
        const raw = cast({ ...v2, librecode_annotations: { timelines: [{ id: 'a', name: 'Repair', color: '#123456' }],
            annotations: [{ id: 'old-annotation', timeline_id: 'a', beginning: 1.25, end: 2, text: 'Existing repair', kind: 'fix' }] } },
        [0.75, 'm', 'Marker'], [2, 'o', colored])
        const first = readCast(raw)
        const next = readCast(writeCast(first.recording, first.title, first.notes, first.layers))
        expect(next.notes).toHaveLength(2)
        expect(next.notes[0]).toMatchObject({ start: 1.25, end: 2, sourceId: 'old-annotation' })
        expect(next.notes[1]).toMatchObject({ start: 0.75, end: 0.75, text: 'Marker' })
    })
})

describe('legacy terminal and database content', () => {
    it('keeps XML commands, ANSI output, exit code and the old depth transition', () => {
        const source = `<events><event id="a" depth="-1" start="0.5" end="2" exit="7"><user_input>printf &quot;&lt;x&gt;&quot;</user_input>
            <system_output>\\u001b[35mError\\u001b[0m</system_output><summary>Test setup</summary></event>
            <event id="b" depth="1" start="2" end="3"><summary>Wrap up</summary></event></events>`
        const result = decode(source, new Scrubber())
        expect(result.steps[0]).toMatchObject({ command: 'printf "<x>"', output: '\x1b[35mError\x1b[0m', exit: 7, sourceId: 'a' })
        expect(result.notes[0]).toMatchObject({ depth: 0, sourceDepth: -1 })
        expect(result.notes[1]).toMatchObject({ depth: 1, sourceDepth: 1, parent: result.notes[0].id })
        expect(() => decode('<!DOCTYPE recording [<!ENTITY file SYSTEM "ignored">]><recording/>', new Scrubber())).toThrow('Invalid legacy XML')
    })

    it('retains a historical description when the database has no replay', () => {
        const content = { version: 2, events: [{ label: 'Configure feature', depth: -1, content: null }, { label: 'Run check', depth: 1, content: null }] }
        const result = decode(JSON.stringify(content, null, 2), new Scrubber())
        expect(result.notes).toHaveLength(2)
        expect(result.notes[1].parent).toBe(result.notes[0].id)
        expect(result.recording.reconstructed).toBe(true)
        expect(result.recording.frames).toEqual([])
    })
})
