<template>
 <div class="terminal" role="region" aria-label="Recorded terminal" tabindex="0">
    <div ref="screen"></div>
 </div>
</template>
<script setup lang="ts">
import {onMounted,onBeforeUnmount,ref,watch} from 'vue'
import {Terminal} from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import type {Frame,Recording} from '../../../shared-types/records'
const props=defineProps<{frames:Frame[];width:number;height:number;at:number;from?:number;to?:number;theme?:Recording['theme'];lineFeedReturns?:boolean;interactive?:boolean;rawScreen?:boolean}>()
const emit=defineEmits<{selected:[value:string];input:[data:string]}>()
const screen=ref<HTMLDivElement>()
const fontSize=15
let term:Terminal|undefined,index=0,busy=false,reset=false,disposed=false
let observer:ResizeObserver|undefined,layout=0,width=0
let finishScreenWrite:(()=>void)|undefined

function fit(){
    cancelAnimationFrame(layout)
    layout=requestAnimationFrame(()=>{
        const grid=screen.value?.querySelector<HTMLElement>('.xterm-screen')
        if(!term||!grid||!width)return
        // Change the rendered cell size without changing the recorded rows or columns.
        term.options.fontSize=fontSize
        if(grid.offsetWidth<=width)return
        let size=Math.max(1,Math.floor(fontSize*width/grid.offsetWidth*4)/4)
        term.options.fontSize=size
        while(grid.offsetWidth>width&&size>1){
            size=Math.max(1,size-.25)
            term.options.fontSize=size
        }
    })
}
function render(){
    if(!term||busy||disposed||props.rawScreen)return
    if(reset||index>props.frames.length||(index&&props.frames[index-1][0]>props.at)){
        term.reset();term.options.convertEol=props.lineFeedReturns??false;term.resize(props.width,props.height);term.clear();index=0;reset=false
    }
    const limit=Math.min(props.to??Infinity,props.at)
    let data=''
    while(index<props.frames.length&&props.frames[index][0]<=limit){
        const [at,kind,text]=props.frames[index]
        if(kind==='r'){
            if(data)break
            const [w,h]=text.split('x').map(Number)
            if(w>0&&h>0)term.resize(w,h)
        }
        if(kind==='o'&&at>=(props.from??0))data+=text
        index++
        if(data.length>60000)break
    }
    if(!data)return
    busy=true
    term.write(data,()=>{busy=false;render()})
}
function screen_write(terminal:Terminal,data:string):Promise<void>{
    if(!data||disposed)return Promise.resolve()
    return new Promise(resolve=>{
        finishScreenWrite=resolve
        terminal.write(data,()=>{finishScreenWrite=undefined;resolve()})
    })
}
async function writeScreen(frames:Frame[],grid?:{width:number;height:number}){
    const terminal=term
    if(!terminal||disposed||!props.rawScreen)return
    if(grid){
        terminal.reset();terminal.options.convertEol=false;terminal.resize(grid.width,grid.height);terminal.clear()
    }
    let data=''
    for(const [,kind,text] of frames){
        if(kind==='o')data+=text
        if(kind==='r'){
            await screen_write(terminal,data);data=''
            if(disposed)return
            const [columns,rows]=text.split('x').map(Number)
            terminal.resize(columns,rows)
        }
    }
    await screen_write(terminal,data)
}
onMounted(()=>{
    term=new Terminal({cols:props.width,rows:props.height,fontFamily:'Consolas, Liberation Mono, monospace',fontSize,lineHeight:1.18,convertEol:props.rawScreen?false:props.lineFeedReturns,scrollback:props.rawScreen?0:5000,disableStdin:!props.interactive,allowProposedApi:false,theme:{background:'#0c1825',foreground:'#ecf4ff',cursor:'#0c1825',red:'#ffa198',green:'#76e2bb',blue:'#83c8ff'}})
    if(props.theme){
        const [black,red,green,yellow,blue,magenta,cyan,white,brightBlack,brightRed,brightGreen,brightYellow,brightBlue,brightMagenta,brightCyan,brightWhite]=props.theme.palette.split(':')
        term.options.theme={foreground:props.theme.fg,background:props.theme.bg,black,red,green,yellow,blue,magenta,cyan,white,
            brightBlack,brightRed,brightGreen,brightYellow,brightBlue,brightMagenta,brightCyan,brightWhite}
    }
    term.onSelectionChange(()=>emit('selected',term?.getSelection().slice(0,2000)??''))
    term.onData(data=>{if(props.interactive)emit('input',data)})
    term.open(screen.value!)
    term.onResize(fit)
    observer=new ResizeObserver(([entry])=>{
        const next=Math.floor(entry.contentRect.width)
        if(next===width)return
        width=next;fit()
    })
    observer.observe(screen.value!)
    render()
})
watch([()=>props.frames,()=>props.width,()=>props.height,()=>props.from,()=>props.to,()=>props.lineFeedReturns],()=>{reset=true;render()})
watch(()=>[props.frames.length,props.at],render)
watch(()=>props.interactive,value=>{if(term)term.options.disableStdin=!value})
defineExpose({focus:()=>term?.focus(),writeScreen})
onBeforeUnmount(()=>{disposed=true;finishScreenWrite?.();observer?.disconnect();cancelAnimationFrame(layout);term?.dispose()})
</script>
<style scoped>
.terminal{overflow:auto;scrollbar-gutter:stable;background:var(--term);min-width:0;min-height:190px;height:100%;padding:clamp(8px,2vw,18px)}
</style>
