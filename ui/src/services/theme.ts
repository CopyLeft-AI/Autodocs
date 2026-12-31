import Dexie from 'dexie'
const db=new Dexie('autodocs-appearance')
db.version(1).stores({settings:'key'})
const settings=db.table<{key:string;value:string}>('settings')
const system=matchMedia('(prefers-color-scheme:light)')
let selected='system'
function render(){document.documentElement.dataset.theme=selected==='system'?(system.matches?'light':'dark'):selected}
export async function getTheme(){return (await settings.get('theme'))?.value||'system'}
export async function setTheme(theme:string){selected=theme;render();await settings.put(JSON.parse(JSON.stringify({key:'theme',value:theme})))}
export async function initTheme(){selected=await getTheme();render();system.addEventListener('change',render)}
