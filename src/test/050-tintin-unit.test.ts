// External
import {expect,describe,it} from 'bun:test'
// Ours
import {tintin_checks} from '../domain/tintin'

describe('TinTin++ v1 manual check export',()=>{
    it('should generate local result choices for each proposed check',()=>{
        const result=tintin_checks(['Check the service','Verify port 8080'])
        expect(result).toContain('#alias {adpass1}')
        expect(result).toContain('#alias {adfail2}')
        expect(result).toContain('#alias {adreport} {adblock0}')
        expect(result).toContain('adresult1;adresult2')
    })
    it('should ignore control syntax in imported labels and handle an empty list',()=>{
        const proposed=tintin_checks(['Show {root}; $var %0 #showme \\n'])
        expect(proposed).not.toContain('{root}')
        expect(proposed).not.toContain('$var')
        expect(proposed).not.toContain('%0')
        expect(tintin_checks([])).toContain('No checks recorded')
    })
})
