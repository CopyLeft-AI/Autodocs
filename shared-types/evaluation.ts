// Ours
import type {Outcome} from './records'

export interface Prediction {start:number;end:number;text:string;depth:number;kind:string;result:Outcome}
export interface Case {at:number;left?:Prediction;right?:Prediction;difference:boolean;example:string}
export interface Metrics {
    model:string;boundary:string;seconds:number;tokens:number;cost?:number
    missed:number;extra:number;wrong:number;outcomes:number;reference:number;adjustments:number
}
export interface Verdict {at:number;winner:'left'|'right'|'tie'|'neither';reason:string;seconds:number}
export interface Trial {
    id:string;session:string;created:string;title:string;cases:Case[];votes:Verdict[]
    results?:{left:Metrics;right:Metrics;votes:Verdict[];agree:number;compared:number}
}
export type Partition='train'|'development'|'held-out'
export interface ExampleCount {id:string;title:string;family:string;revision:number;partition:Partition;count:number;source:string}
export interface Candidate {
    id:string;name:string;created:string;active:boolean;reason:string
    examples:ExampleCount[];machine:string;fingerprint:string
    scores:{partition:Partition;correct:number;baseline:number;total:number}[]
}
