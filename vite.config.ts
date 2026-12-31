import vue from '@vitejs/plugin-vue'
import {defineConfig} from 'vite'
export default defineConfig({root:'ui',plugins:[vue()],build:{outDir:process.env.WEB_DIST || '../dist',emptyOutDir:false}})
