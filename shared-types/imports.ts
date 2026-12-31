import type {Summary} from './records'
export const PART_BYTES=2*1024*1024
export const MAX_TRANSFER=128*1024*1024
export interface UploadParts {id:string;next:number;size:number;expires:number}
export interface ImportOptions {
    title?:string;source?:string;project?:string;license?:string;consent?:string;retainOriginal?:boolean
    archive?:boolean;separate?:boolean;layerInto?:string;preview?:boolean
}
export interface ImportResult extends Summary{
    duplicate?:boolean;matching?:string;excerpt?:string;warnings?:string[]
    hasAudio?:boolean;canKeep?:boolean;originalAvailable?:boolean
}
export interface Removal {
    notes:number;audio:number;grants:number;jobs:number;guides:string[];original:boolean;live:boolean
}
