import {createApp} from 'vue'
import {createPinia} from 'pinia'
import {type RouteRecordRaw,createRouter,createWebHistory} from 'vue-router'
import PrimeVue from 'primevue/config'
import App from './App.vue'
import {notify} from './services/status'
import {initTheme} from './services/theme'
import './theme.css'
const routes:RouteRecordRaw[]=[
    {path:'/',component:()=>import('./pages/Library.vue')},
    {path:'/reviews',component:()=>import('./pages/Library.vue')},
    {path:'/sessions/:id',component:()=>import('./pages/Studio.vue')},
    {path:'/terminal-sessions/:id',redirect:to=>'/sessions/'+to.params.id},
    {path:'/terminal-session/:id',redirect:to=>'/sessions/'+to.params.id},
    {path:'/live/:id',component:()=>import('./pages/Live.vue')},
    {path:'/join/:key',component:()=>import('./pages/Live.vue')},
    {path:'/answer/:code',component:()=>import('./pages/Answer.vue')},
    {path:'/excerpt/:code',component:()=>import('./pages/Excerpt.vue')},
    {path:'/read/:code',component:()=>import('./pages/Reader.vue')},
    {path:'/guides/:id?',component:()=>import('./pages/Guides.vue')},
    {path:'/search',component:()=>import('./pages/Search.vue')},
    {path:'/documents/:id',component:()=>import('./pages/Search.vue')},
    {path:'/jobs/:id?',component:()=>import('./pages/Jobs.vue')},
    {path:'/evaluate/:id?',component:()=>import('./pages/Evaluate.vue')},
    {path:'/settings',component:()=>import('./pages/Settings.vue')},
    {path:'/compare/:id/:other?',component:()=>import('./pages/Compare.vue')},
    {path:'/:pathMatch(.*)*',redirect:'/'}
]
const router=createRouter({history:createWebHistory(),routes,scrollBehavior:to=>to.hash?{el:to.hash}:{top:0}})
void initTheme().catch(notify)
const app=createApp(App)
app.config.errorHandler=e=>notify(e)
app.use(createPinia()).use(router).use(PrimeVue,{unstyled:true,ripple:false}).mount('#app')
