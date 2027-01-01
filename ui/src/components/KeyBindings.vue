<template>
 <div class="stack">
    <p>Select an action, then press the key to use for it. Press Tab to leave a field. Escape closes this window.</p>
    <p>On the timeline, Ctrl + wheel zooms around the pointer and Shift + wheel scrolls. In the Tree, ↑ and ↓ move between annotation boundaries. Press ? for help.</p>
    <p>Tree · click for the last item, right-click for the start. With an event selected, A and E seek to those boundaries in start-to-end order. Shift+A and Shift+E mark a range. Comma and period step through entries.</p>
    <p>Control with Left or Right seeks by five seconds. Control with Z undoes an edit. Add Shift to redo.</p>
    <div class="between" v-for="name of ids" :key="name">
        <label :for="'key-'+name">{{commands[name][0]}}</label>
        <input :id="'key-'+name" type="text" readonly :value="display(keys[name])" @keydown="assign(name,$event)">
    </div>
    <p role="status">{{message}}</p>
    <Button label="Reset shortcuts" @click="reset"/>
 </div>
</template>
<script setup lang="ts">
// External
import {ref} from 'vue'
import Button from 'primevue/button'
// Ours
import {commands,ids,defaults,remember_keys,type Bindings,type Command} from '../services/shortcuts'
import {useWorkspace} from '../stores/workspace'
const keys=defineModel<Bindings>({required:true})
const account=useWorkspace().user!.id,message=ref('')
const display=(key:string)=>key===' '?'Space':key.toUpperCase()
/** Never take over Tab, browser commands or input method composition. */
async function assign(name:Command,e:KeyboardEvent):Promise<void>{
    const key=e.key.toLowerCase()
    if(e.ctrlKey||e.altKey||e.metaKey||e.isComposing||['tab','escape','shift','dead'].includes(key))return
    e.preventDefault()
    const old=ids.find(k=>keys.value[k]===key)
    if(old&&old!==name){message.value='Already used for '+commands[old][0];return}
    const previous=keys.value[name]
    keys.value[name]=key
    if(old===name&&previous===key)return
    await remember_keys(account,keys.value)
    message.value='Shortcut saved'
}
/** Revert both the view and persistent mappings. */
async function reset():Promise<void>{keys.value=defaults();await remember_keys(account,keys.value);message.value='Default shortcuts restored'}
</script>
<style scoped>input{width:9rem;text-align:center;font-family:var(--mono)}</style>
