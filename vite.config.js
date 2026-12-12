import { readFile } from 'node:fs/promises'
import { defineConfig, transformWithEsbuild } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  base: '/XIAOKAI/',
  plugins: [react(), {
    name: 'inline-portfolio-video-policy',
    transformIndexHtml: {
      order: 'pre',
      async handler(html) {
        // The parser can start the exact file the player will adopt, even
        // while the JS entry is in transit. Both run the same source policy.
        const source = await readFile(new URL('./src/videoQuality.js', import.meta.url), 'utf8')
        const { code } = await transformWithEsbuild(source, 'videoQuality.js', {
          loader: 'js', format: 'iife', globalName: 'portfolioQuality', minify: true, target: 'es2020',
        })
        return html.replace('/* @inline-video-quality */', () => code)
      },
    },
  }],
})
