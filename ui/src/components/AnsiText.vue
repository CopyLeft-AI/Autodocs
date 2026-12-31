<template><pre class="ansi"><span v-for="(part,i) in spans" :key="i" :style="part.style">{{part.text}}</span></pre></template>
<script setup lang="ts">
import {computed} from 'vue'
const props=defineProps<{value:string}>()
const palette=['#25394d','#ffa198','#76e2bb','#ffca74','#83c8ff','#deacf6','#93edef','#e9f4ff','#94a6ba','#ffc1b5','#9dffbd','#ffe38f','#b4deff','#fac2ff','#afffff','#ffffff']
function color(n:number){
    if(n<16)return palette[n]
    if(n>=232){const b=8+10*(n-232);return 'rgb('+[b,b,b]+')'}
    const levels=[0,95,135,175,215,255];n-=16
    return 'rgb('+[levels[Math.floor(n/36)],levels[Math.floor(n/6)%6],levels[n%6]]+')'
}
const spans=computed(()=>{
    const result:{text:string;style:Record<string,string>}[]=[]
    let style:Record<string,string>={}
    for(const text of props.value.split(/(\x1b\[[\d;]*m)/)){
        if(!text.startsWith('\x1b[')||!text.endsWith('m')){result.push({style:{...style},text});continue}
        const codes=text.slice(2,-1).split(';').map(Number)
        for(let i=0;i<codes.length;i++){
            const c=codes[i]
            if(c===0)style={}
            if(c===1)style.fontWeight='bold'
            if(c===22)delete style.fontWeight
            if(c===4)style.textDecoration='underline'
            if(c===24)delete style.textDecoration
            if(c===39)delete style.color
            if(c===49)delete style.backgroundColor
            if(c>=30&&c<=37||c>=90&&c<=97)style.color=color(c>=90?c-82:c-30)
            if(c>=40&&c<=47||c>=100&&c<=107)style.backgroundColor=color(c>=100?c-92:c-40)
            if(c===38||c===48){
                const k=c===38?'color':'backgroundColor'
                const mode=codes[++i]
                if(mode===5)style[k]=color(codes[++i])
                if(mode===2){style[k]='rgb('+codes.slice(i+1,i+4).join(',')+')';i+=3}
            }
        }
    }
    return result
})
</script>
<style scoped>.ansi{color:#eaf4ff;line-height:1.6}</style>
