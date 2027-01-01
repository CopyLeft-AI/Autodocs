import {test,expect} from 'bun:test'
import {conversation} from '../analysis/conversation'
import {Scrubber} from '../domain/privacy'
import type {Session} from '../../shared-types/records'
const s={duration:25,steps:[{id:'one',start:0,end:25}]} as Session
const event=(idx:number)=>({idx,summary:'echo',program:'sh',depth:0,xml:'<event><user_input timestamp="'+idx+'">command</user_input></event>'})
test('keeps command evidence, nested goals, repairs and post-output verdicts',()=>{
 const content=[event(1),event(2),event(3),{idx:4,marks:[[1,'error'],[2,'repair']]},{idx:5,outcomes:[[1,'failure'],[2,'success']]},
 {idx:6,branch:[1,3],summary:'Goal',outcome:'success'},{idx:7,branch:[1,2],summary:'Correct input'}]
 const [goal,sub,first,next,last]=conversation({content:content.map(r=>JSON.stringify(r))},s,'model',new Scrubber())
 expect(goal).toMatchObject({start:1,end:3,result:'success'})
 expect(sub.parent).toBe(goal.id)
 expect(first).toMatchObject({parent:sub.id,kind:'mistake',result:'failure',tool:'sh',evidence:['one']})
 expect(next).toMatchObject({kind:'fix',result:'success'})
 expect(last.parent).toBe(goal.id)
})
test('rejects broken references and duplicate ordinal numbers',()=>{
 for(const item of [event(1),{idx:2,branch:[1,3],summary:'missing'}])expect(()=>conversation({content:[event(1),item]},s,'model',new Scrubber())).toThrow()
})
