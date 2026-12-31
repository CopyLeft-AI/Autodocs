// Ours
import {clock,type Session,type Step} from '../../shared-types/records'
import {linked,suppressed} from './knowledge'
import {plain} from './privacy'
import {failed} from './review'

interface Line {label:string;run?:string[];reason?:string}
interface Plan {image:string;lines:Line[]}
const quoted=(value:string)=>"'"+value.replaceAll("'","'\"'\"'")+"'"
const one=(value:string)=>plain(value).replace(/[\r\n]/g,' ').replace(/\\+$/,'').slice(0,480)

/** One file, strict unified diff hunks, no arbitrary patch paths, modes or shell fragments. */
export function patch_script(step:Step,expected:string):string|undefined{
    const target=step.path?.replace(/^\//,'')
    if(!target||target.length>255||!/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(target)||
        target.split('/').some(p=>!p||p==='..'||p==='.')||!step.diff||!/^[a-f0-9]{64}$/.test(expected))return
    const raw=step.diff.replace(/\r\n/g,'\n').replace(/\n$/,'').split('\n')
    if(!raw[0]?.startsWith('--- ')||!raw[1]?.startsWith('+++ ')||!raw[2]?.startsWith('@@ '))return
    let minus=0,plus=0
    for(const text of raw.slice(2)){
        const header=text.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/)
        if(header){
            if(minus||plus)return
            minus=Number(header[1]??1);plus=Number(header[2]??1);continue
        }
        if(text==='\\ No newline at end of file')continue
        if(!/^[ +-]/.test(text)||text.includes('\0')||/PRIVATE|redacted/i.test(text))return
        if(text[0]!=='-')plus--
        if(text[0]!=='+')minus--
        if(minus<0||plus<0)return
    }
    if(minus||plus)return
    const diff=['--- a/'+target,'+++ b/'+target,...raw.slice(2),''].join('\n')
    const bytes=Buffer.from(diff).toString('base64')
    return [
        'set -eu',
        'file='+quoted('./'+target),
        'test -f "$file" && test ! -L "$file" || exit 65',
        'test "$(realpath -- "$file")" = "$PWD/'+target+'" || exit 65',
        'printf "%s  %s\\n" '+quoted(expected)+' "$file" | sha256sum --check --strict -',
        'printf %s '+quoted(bytes)+' | base64 -d | patch --batch --forward --fuzz=0 --no-backup-if-mismatch --reject-file=- -- "$file"'
    ].join('\n')
}

/** A reviewer must link the exact step, approve success and explicitly authorize automation. */
function line(s:Session,step:Step):Line{
    const label=clock(step.start,true)+' '+one(step.id)+' · '+one(step.diff?'Edit '+step.path:step.command||'Terminal output')
    const note=linked(s,step).find(n=>n.evidence.includes(step.id)&&n.automate===step.id&&n.status==='accepted'&&n.editor)
    if(!note)return {label,reason:'Requires an approved automation decision'}
    if(note.result!=='success'||note.kind==='mistake'||failed(step))return {label,reason:'Outcome is not a confirmed success'}
    if(step.diff){
        const body=patch_script(step,note.preimage??'')
        if(!body)return {label,reason:'Requires a reviewed patch and exact starting file digest'}
        return {label,run:['/bin/sh','-ec',body]}
    }
    const cmd=step.command.trim()
    if(step.exit!==0)return {label,reason:'No successful process exit recorded'}
    if(!/^(?:pwd|ls|cat|echo|printf|python3?|node|bun|cargo|make|cmake|npm|apt-get|dnf|apk|nginx|curl|git)(?: +[A-Za-z0-9_.,=+:@%/-]+)*$/.test(cmd)||
        /\b(?:private|redacted)\b/i.test(cmd))return {label,reason:'Interactive, host-specific or unsupported command'}
    return {label,run:cmd.split(/ +/)}
}
/** Construct a human-readable preview without ever evaluating captured shell text. */
export function plan(s:Session):Plan{
    const steps=s.steps.filter(t=>!suppressed(s,t))
    const image=steps.some(e=>/\b(dnf|yum)\b/.test(e.command))?'fedora:latest':steps.some(e=>/\bapk\b/.test(e.command))?'alpine:latest':'debian:stable-slim'
    return {image,lines:steps.map(t=>line(s,t))}
}

/** Execute only after the caller sets DRY_RUN=0. Dockerfile builds are separately opt-in. */
export function automate(s:Session,docker:boolean):string{
    const selected=plan(s)
    const result=docker?['FROM '+selected.image,'WORKDIR /work','ARG APPLY=0']:
        ['#!/usr/bin/env bash','set -euo pipefail','DRY_RUN=$'+'{DRY_RUN:-1}','case "$DRY_RUN" in 0|1) ;; *) exit 64 ;; esac']
    result.push('# Review skipped work before executing. A zero exit does not prove that the goal was met.')
    for(const row of selected.lines){
        result.push('# '+row.label)
        if(!row.run){result.push('# Manual review. '+row.reason);continue}
        if(docker){
            result.push('RUN '+JSON.stringify(['/bin/sh','-ec','if [ "$APPLY" = 1 ]; then exec "$@"; else printf "%s\\n" "$0"; fi',row.label,...row.run]))
        }else{
            result.push('if [[ "$DRY_RUN" == 1 ]]; then','    printf "%s\\n" '+quoted(row.label),'else','    '+row.run.map(quoted).join(' '),'fi')
        }
    }
    return result.join('\n')+'\n'
}
