// Derive the lowest permitted playback tier from the full-size portfolio edits.
// Portrait stays at 720x1280. High motion and foliage receive more bitrate.
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rename, rmdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
const media = join(root, 'public', 'media')
const clips = {
  'portfolio-hero-web': { peak: 1220 },
  'mmd03-middle-loop': { peak: 1450 },
  'pcg-demo': { peak: 1560 },
  'escape-pc-demo': { peak: 1270 },
  'vr-extension-demo': { peak: 1420 },
  'bg3-ai-reconstruction': { peak: 1520 },
  'zero-echo-highlights': { peak: 1120 },
  'unity-ar-pet': { peak: 1360, portrait: true },
  'stylized-breakdown-web': { reuse: 'stream' },
  'unity-genshin-furina': { reuse: 'previews' },
  'taptap-first-light': { reuse: 'stream' },
}

async function inspect(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_type,codec_name,width,height,pix_fmt:format=duration,bit_rate', '-of', 'json', file], { windowsHide: true })
  return JSON.parse(stdout)
}

const names = process.argv.length > 2 ? [...new Set(process.argv.slice(2))] : Object.keys(clips)
if (names.some(name => !Object.hasOwn(clips, name))) throw Error('Unknown film')
await mkdir(join(root, 'tmp'), { recursive: true })
const stage = await mkdtemp(join(root, 'tmp', 'clarity-'))
const out = join(media, 'clarity')
await mkdir(out, { recursive: true })

async function prepare(name) {
  const { peak, portrait, reuse } = clips[name]
  const filename = `${name}.mp4`
  const master = join(media, 'films', filename)
  const dest = join(stage, filename)
  if (reuse) {
    await copyFile(join(media, reuse, filename), dest)
  } else {
    const width = portrait ? 720 : 1280
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-n', '-threads', '2', '-i', master,
      '-map', '0:v:0', '-an', '-vf', `fps=24,scale=${width}:-2:flags=lanczos,setsar=1`,
      '-c:v', 'libx264', '-threads', '3', '-preset', 'slow', '-crf', '21', '-pix_fmt', 'yuv420p',
      '-profile:v', 'high', '-maxrate', `${peak}k`, '-bufsize', `${peak}k`,
      '-g', '36', '-keyint_min', '12', '-movflags', '+faststart', dest], { windowsHide: true })
  }
  const [orig, encoded] = await Promise.all([inspect(master), inspect(dest)])
  const v = encoded.streams.find(s => s.codec_type === 'video')
  const audio = file => file.streams.some(s => s.codec_type === 'audio')
  if (v.width !== (portrait ? 720 : 1280) || v.height !== (portrait ? 1280 : 720) ||
      v.codec_name !== 'h264' || v.pix_fmt !== 'yuv420p' || audio(orig) !== audio(encoded) ||
      Math.abs(+encoded.format.duration - +orig.format.duration) > 0.1) throw Error(`Invalid output for ${name}`)
  await rename(dest, join(out, filename))
  console.log(`${name} ${v.width}x${v.height} ${Math.ceil(encoded.format.bit_rate / 1000)} kbps ${(await stat(join(out, filename))).size} bytes`)
}
await Promise.all(Array.from({ length: 2 }, async () => {
  while (names.length) await prepare(names.shift())
}))
await rmdir(stage)
