import type {Step} from './records'
export type Pair=[Step|undefined,Step|undefined]
export interface Match {a:string;b:string}
/** Partition the sequence at explicit anchors. Never reorder commands on either clock. */
export function align_with(a:Step[],b:Step[],anchors:Match[]=[]):Pair[]{
    if(!anchors.length)return align(a,b)
    const left=new Map(a.map((t,i)=>[t.id,i])),right=new Map(b.map((t,i)=>[t.id,i]))
    const result:Pair[]=[]
    let start=0,other=0
    for(const pair of anchors){
        const x=left.get(pair.a),y=right.get(pair.b)
        if(x===undefined||y===undefined||x<start||y<other)throw new RangeError('Choose distinct steps in chronological order')
        for(const row of align(a.slice(start,x),b.slice(other,y)))result.push(row)
        result.push([a[x],b[y]])
        start=x+1;other=y+1
    }
    return result.concat(align(a.slice(start),b.slice(other)))
}
/** Ordered alignment. Only anchor exact commands or matching edited paths; never equate results. */
export function align(a:Step[],b:Step[]):Pair[]{
    const key=(s:Step)=>s.path?'file '+s.path:s.command.trim().replace(/\s+/g,' ')
    const left=a.map(key),right=b.map(key),pairs:Pair[]=[]
    let i=0,j=0
    const match=(x:number,y:number)=>!!left[x]&&left[x]===right[y]
    while(i<a.length&&j<b.length){
        if(match(i,j)){pairs.push([a[i++],b[j++]]);continue}
        let gap=1
        while(gap<64&&!match(i+gap,j)&&!match(i,j+gap))gap++
        if(gap===64){pairs.push([a[i++],undefined],[undefined,b[j++]]);continue}
        if(match(i+gap,j))while(gap-->0)pairs.push([a[i++],undefined])
        else while(gap-->0)pairs.push([undefined,b[j++]])
    }
    while(i<a.length)pairs.push([a[i++],undefined])
    while(j<b.length)pairs.push([undefined,b[j++]])
    return pairs
}
