// Build progressive MP4s from the checked-in full-length edits. Run with Node and FFmpeg.
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
const media = join(root, 'public', 'media')
// Width, target video bitrate and peak bitrate (kbit/s). Portrait edits keep their aspect.
const clips = {
  'portfolio-hero-web': [960, 490, 700],
  'mmd03-middle-loop': [960, 530, 720],
  'pcg-demo': [960, 650, 820],
  'escape-pc-demo': [960, 520, 700],
  'vr-extension-demo': [960, 580, 760],
  'bg3-ai-reconstruction': [960, 620, 800],
  'unity-genshin-furina': [1280, 0, 0],
  'unity-ar-pet': [432, 480, 660],
  'zero-echo-highlights': [960, 470, 620],
  'stylized-breakdown-web': [1280, 640, 800],
  'taptap-first-light': [1280, 420, 600],
}

const temp = join(root, 'tmp')
await mkdir(temp, { recursive: true })
const stage = await mkdtemp(join(temp, 'stream-'))
const output = join(media, 'stream')
await mkdir(output, { recursive: true })

function run(exe, args) {
  return exec(exe, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
}

async function probe(path) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_type,codec_name,width,height,pix_fmt:format=duration,size,bit_rate', '-of', 'json', path])
  return JSON.parse(stdout)
}

async function make(name) {
  const [width, bitrate, peak] = clips[name]
  const input = join(media, 'films', `${name}.mp4`)
  const prepared = join(stage, `${name}.mp4`)
  const info = await probe(input)
  if (!bitrate) {
    // This static portrait is already just 0.56 MB with a sharp 720p render.
    await copyFile(join(media, 'previews', `${name}.mp4`), prepared)
  } else {
    const fps = name === 'stylized-breakdown-web' || name === 'taptap-first-light' ? 30 : 24
    const audio = info.streams.some(s => s.codec_type === 'audio')
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-n', '-threads', '2', '-i', input,
      '-map', '0:v:0', ...(audio ? ['-map', '0:a:0', '-c:a', 'aac', '-b:a', '80k'] : ['-an']),
      '-vf', `fps=${fps},scale=w=${width}:h=-2:flags=lanczos,setsar=1`, '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-preset', 'medium', '-threads', '3',
      '-b:v', `${bitrate}k`, '-maxrate', `${peak}k`, '-bufsize', `${peak}k`,
      '-x264-params', 'vbv-init=0.55', '-g', String(fps * 2), '-keyint_min', String(fps),
      '-movflags', '+faststart', prepared])
  }
  const result = await probe(prepared)
  const bytes = await readFile(prepared)
  const moov = bytes.indexOf('moov'), mdat = bytes.indexOf('mdat')
  const video = result.streams.find(s => s.codec_type === 'video')
  if (moov < 0 || mdat <= moov || video?.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p'
      || Number(result.format.bit_rate) > 1_000_000
      || Math.abs(Number(result.format.duration) - Number(info.format.duration)) > 0.15
      || result.streams.some(s => s.codec_type === 'audio') !== info.streams.some(s => s.codec_type === 'audio')) {
    throw new Error(`Unexpected output metadata: ${name}`)
  }
  await copyFile(prepared, join(output, `${name}.mp4`))
  console.log(`${name}: ${video.width}x${video.height} | ${result.format.duration}s | ${Math.round(result.format.bit_rate / 1000)} kbps | ${(await stat(prepared)).size} bytes`)
}

const queue = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(clips)
if (queue.some(name => !Object.hasOwn(clips, name))) throw new Error('Unknown preview')
await Promise.all(Array.from({ length: 2 }, async () => {
  while (queue.length) await make(queue.shift())
}))
