import { execFileSync } from 'node:child_process'
import { mkdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { filmShots } from '../src/filmShots.js'

const media = fileURLToPath(new URL('../public/media/', import.meta.url))
const destination = join(media, 'stills')
mkdirSync(destination, { recursive: true })
for (const [clip, shots] of Object.entries(filmShots)) {
  const input = join(media, 'films', `${clip}.mp4`)
  const sizes = shots.map(([time], i) => {
    const file = join(destination, `${clip}-${i + 1}.webp`)
    const width = clip === 'stylized-breakdown-web' ? 1600 : 1280
    const filter = `scale='min(iw,${width})':-2:flags=lanczos`
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-threads', '2', '-ss', String(time), '-i', input,
      '-vf', filter, '-frames:v', '1', '-an', '-c:v', 'libwebp', '-quality', '82', '-y', file])
    return Math.round(statSync(file).size / 1024)
  })
  console.log(clip, sizes, 'KiB')
}
