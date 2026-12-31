<template><section v-if="error" class="page"><h2>Unable to display this view</h2><p>{{error}}</p><button @click="error=''">Try again</button></section><slot v-else/></template>
<script setup lang="ts">
import {onErrorCaptured,ref} from 'vue'
import {notify} from '../services/status'
const error=ref('')
onErrorCaptured((e,_instance,info)=>{
 if(info.includes('render')||info.includes('setup'))error.value=String(e)
 notify(e);return false
})
</script>
