// Ours
import type { Hit } from './records'

export interface Filters {
    q?: string
    mode?: 'ask'|'search'|'hint'
    session?: string
    kind?: string
    project?: string
    source?: string
    path?: string
    format?: string
    tool?: string
    tag?: string
    since?: string
    until?: string
    at?: number
    end?: number
    semantic?: boolean
    limit?: number
}
export interface DocumentInfo {id:string;path:string;created:string;revision:number}
export interface DocumentVersion extends DocumentInfo {body:string}
export interface Change extends DocumentInfo {action:'created'|'edited'|'removed';previous?:string;changes?:string[]}
export interface Ranked extends Hit {indexId:string;row:number;weight:number}

/** Share the exact chunk boundaries between indexing, citations and reading. */
export function sections(body:string):string[]{
    return body.split(/\n(?=#|\n)/).flatMap(chunk=>chunk.match(/[\s\S]{1,4000}/gu)??[''])
}
