import type {Note} from './records'
export const providers=['rules','llamacpp','ollama','openai','cloudtemple','legacy','ssh'] as const
export interface SshConfig {
    host:string; port:number; user:string; auth:'agent'|'password'|'key'
    secret?:string; hasSecret?:boolean; engine:'ollama'|'llamacpp'; gguf?:string
}
export interface Model {
    ssh?:SshConfig
    provider:typeof providers[number]; url:string; model:string; alternatives:string[]
    key?:string; hasKey?:boolean; context:number; output:number; thinking:number; effort:'low'|'medium'|'high'
    temperature:number; threads:number; timeout:number; attempts:number; local:boolean
    revision?:string; inputPrice?:number; outputPrice?:number; raw?:boolean
}
export interface Settings {
    promptStyle?:'trained'|'conversation'
    boundaries:Model; annotate:Model; concurrency:number; requests:number; maxRetries:number
    localRequests?:number
    profiles?:ModelProfile[]
    sharedPrefix:boolean; terms:string[]; allowCloud:boolean; keepTraces:boolean; allowOriginal:boolean
    traceHours?:number;summaryWordLimit?:number
}
export interface ModelProfile {id:string;stage:Stage;name:string;model:Model}
export interface Quota {active:number;waiting:number;limit:number}
export interface Diagnostics {recordings:Quota;local:Quota;remote:Quota;boundaries:string;descriptions:string;whisper:boolean;embeddings:boolean;uptime:number}
export interface RunOptions {promptStyle?:'trained'|'conversation';boundaryModel:string;annotateModel:string;allowThinking:boolean;summaryWordLimit:number;rules:boolean;boundaryProfile?:string;annotateProfile?:string}
export type Stage='boundaries'|'annotate'
export type JobState='queued'|'running'|'waiting'|'paused'|'cancelled'|'failed'|'complete'
export interface Trace {stage:Stage;index:number;attempt:number;model:string;prompt:string;reasoning:string;answer:string;error?:string;elapsed:number;at:string;usage:Record<string,number>;finish?:string;settings?:Record<string,unknown>}
export interface Job {
    current?:string
    protocol?:string;retention?:'off'|'enabled'|'expired'|'cleared';estimatedCost?:number;sourceRevision?:number
    id:string;session:string;title:string;created:string;state:JobState;options:RunOptions
    total:number;scanned:number;written:number;events:number;elapsed:number;eta:number|null
    retries:number;next:number;error:string;log:string[];preview:Note[];traces:Trace[]
    usage:{cpu:number;rss:number};config:Settings
}
