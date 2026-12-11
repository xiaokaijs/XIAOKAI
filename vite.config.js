import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { inlineStartData } from './src/inlineStartData.js'

const hero = inlineStartData['portfolio-hero-web.mp4']

export default defineConfig({
  base: '/XIAOKAI/',
  define: {
    'import.meta.env.VITE_HERO_OPENING_MIME': JSON.stringify(hero.mime),
    'import.meta.env.VITE_HERO_OPENING_REVISION': JSON.stringify(hero.revision),
  },
  plugins: [react()],
})
