// External
import {describe,expect,it} from 'bun:test'
// Ours
import {clock,parse_clock} from '../../shared-types/records'

describe('editing a visible recording timestamp',()=>{
    it('should accept time fields and fractional seconds with either decimal separator',()=>{
        expect(parse_clock('0')).toBe(0)
        expect(parse_clock('3,125')).toBe(3.125)
        expect(parse_clock(' 90:01.500 ')).toBe(5401.5)
        expect(parse_clock(clock(3605.625,true))).toBe(3605.625)
    })
    it('should not seek to zero for a blank field or a partially typed time',()=>{
        for(const value of ['','.',':02','01:60','01:00:60','0.1:20','Infinity','-1','1:','1:2:3:4','4e2']){
            expect(parse_clock(value)).toBeUndefined()
        }
    })
})
