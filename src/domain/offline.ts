// Ours
import type {Edition} from '../../shared-types/records'

/** Text-only, self-contained export. Recording links and transcripts stay private. */
export function offline(g:Edition):string {
    const escape=(s:string)=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
    const blocks=g.instructions.map((s,i)=>{
        const example=s.command?'<pre><code>'+escape(s.command)+'</code></pre>':''
        const hints=s.hints?.map((t,j)=>'<details><summary>Hint '+(j+1)+'</summary>'+escape(t)+'</details>').join('')??''
        const expected=s.expected?'<details><summary>Compare your result</summary><pre>'+escape(s.expected)+'</pre></details>':''
        return '<article><small>'+escape(s.branch)+'</small><h2>'+(i+1)+'. '+escape(s.title)+'</h2><p>'+escape(s.reason)+'</p>'+example+
            '<pre>'+escape(s.detail)+'</pre>'+hints+expected+'<label><input type="checkbox"> I checked this step</label></article>'
    })
    return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
        '<title>'+escape(g.title)+'</title><style>body{font:17px/1.6 system-ui;color:#162739;max-width:740px;margin:6vh auto;padding:0 6vw}h1,h2{line-height:1.2}article{border-top:1px solid #c2cbd8;margin:2em 0;break-inside:avoid;padding:1em 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#eef4f7;padding:1em}pre:empty{display:none}summary{cursor:pointer;color:#115cbc}label{display:block;margin-top:1em}</style>'+
        '<main><small>AutoDocs · Edition '+g.revision+'</small><h1>'+escape(g.title)+'</h1><p>'+escape(g.description)+'</p>'+blocks.join('')+'</main></html>'
}
