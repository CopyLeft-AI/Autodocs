import {test,expect} from 'bun:test'
import {conversationRecording} from '../../shared-types/echo'
import {readCast,writeCast} from '../domain/cast'
import {Scrubber} from '../domain/privacy'

test('only replays matching visible text, never hidden, masked or scrubbed keys',()=>{
 const source=[{version:2,width:80,height:24},[1,'i','ls\r'],[2,'o','ls\r\n'],
    [3,'i','hidden\r'],[4,'o','***\r\n'],[5,'i','redacted\r'],[6,'o','redacted\r\n'],
    [7,'i','silent']].map(x=>JSON.stringify(x)).join('\n')
 const {recording}=readCast(source,new Scrubber(['redacted']))
 expect(JSON.stringify(recording)).not.toMatch(/hidden|silent|redacted/)
 expect(writeCast(recording,'test')).not.toContain('"i"')
 expect(conversationRecording(recording).frames.filter(f=>f[1]==='i')).toEqual([[1,'i','ls\r']])
})
