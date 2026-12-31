/** Times in a clip are independent from times in the original terminal recording. */
export interface AudioInfo {id:string;mime:string;caption:string;speaker:string;role:'interview'|'followup'}
export interface Followup {text:string;at:number;options:string[];excerpt:string;until:number}
export interface Pointer {at:number;play:boolean;note:string;author:string;updated:number;serial:number}
export interface Invitation {url:string;until:number}
export interface ExcerptData {start:number;end:number;text:string;purpose:string}
export interface ExcerptGrant {id:string;start:number;end:number;until:number;purpose:string;request:string;revision:number}
