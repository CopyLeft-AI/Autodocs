import {test,expect} from 'bun:test'
import {findPauses,shortenPauses} from '../../shared-types/pauses'
test('compressing a day of idle time preserves the exact seek and edit clock',()=>{
 const end=86405000
 const scale=shortenPauses(findPauses([1000,86401000].map(timeMs=>({timeMs})),end),end)
 expect(scale.durationMs).toBe(7000)
 for(const t of [0,500,1000,500000,86401000,end])expect(scale.toReal(scale.toView(t))).toBeCloseTo(t)
})
