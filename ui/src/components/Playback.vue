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
const props=defineProps<{frames:Frame[];width:number;height:number;at:number;from?:number;to?:number;theme?:Recording['theme']}>()
const emit=defineEmits<{selected:[value:string]}>()
const screen=ref<HTMLDivElement>()
let term:Terminal|undefined,index=0,busy=false,reset=false,disposed=false
function render(){
    if(!term||busy||disposed)return
    if(reset||index>props.frames.length||(index&&props.frames[index-1][0]>props.at)){
        term.reset();term.resize(props.width,props.height);term.clear();index=0;reset=false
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
onMounted(()=>{
    term=new Terminal({cols:props.width,rows:props.height,fontFamily:'Consolas, Liberation Mono, monospace',fontSize:15,lineHeight:1.18,scrollback:5000,disableStdin:true,allowProposedApi:false,theme:{background:'#0c1825',foreground:'#ecf4ff',cursor:'#0c1825',red:'#ffa198',green:'#76e2bb',blue:'#83c8ff'}})
    if(props.theme){
        const [black,red,green,yellow,blue,magenta,cyan,white,brightBlack,brightRed,brightGreen,brightYellow,brightBlue,brightMagenta,brightCyan,brightWhite]=props.theme.palette.split(':')
        term.options.theme={foreground:props.theme.fg,background:props.theme.bg,black,red,green,yellow,blue,magenta,cyan,white,
            brightBlack,brightRed,brightGreen,brightYellow,brightBlue,brightMagenta,brightCyan,brightWhite}
    }
    term.onSelectionChange(()=>emit('selected',term?.getSelection().slice(0,2000)??''))
    term.open(screen.value!);render()
})
watch([()=>props.frames,()=>props.width,()=>props.height,()=>props.from,()=>props.to],()=>{reset=true;render()})
watch(()=>[props.frames.length,props.at],render)
onBeforeUnmount(()=>{disposed=true;term?.dispose()})
</script>
<style scoped>
.terminal{overflow:auto;background:var(--term);min-width:0;min-height:190px;height:100%;padding:18px}
.terminal>div{width:max-content}.terminal :deep(.xterm){padding-right:12px}
</style>
