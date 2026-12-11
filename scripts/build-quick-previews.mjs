// Complete MP4 edits for visitors on connections around 200 kbit/s.
// Run `node scripts/build-quick-previews.mjs [clip ...]` with FFmpeg and ffprobe on PATH.
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { buildInlineStarts, mp4Boxes, startClips } from './build-inline-starts.mjs'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
const films = join(root, 'public', 'media', 'films')
const output = join(root, 'public', 'media', 'quick')
// Width, frame rate, target and peak video bitrate in kbit/s. Slow UI shots
// keep more pixels and use fewer frames. The portrait AR recording keeps 9:16.
const clips = {
  'stylized-breakdown-web': [800, 15, 121, 154],
  'taptap-first-light': [640, 15, 122, 154],
  'portfolio-hero-web': [512, 24, 151, 180],
  'mmd03-middle-loop': [512, 24, 150, 180],
  'pcg-demo': [512, 20, 152, 180],
  'escape-pc-demo': [512, 20, 151, 180],
  'vr-extension-demo': [512, 20, 152, 180],
  'bg3-ai-reconstruction': [512, 20, 152, 180],
  'unity-genshin-furina': [640, 20, 147, 180],
  'unity-ar-pet': [288, 20, 151, 180],
  'zero-echo-highlights': [512, 20, 150, 180],
}

const names = process.argv.length > 2 ? [...new Set(process.argv.slice(2))] : Object.keys(clips)
if (names.some(name => !Object.hasOwn(clips, name))) throw new Error('Unknown clip name')
const rebuildStarts = names.some(name => startClips.includes(name))
await Promise.all([mkdir(join(root, 'tmp'), { recursive: true }), mkdir(output, { recursive: true })])
const stage = await mkdtemp(join(root, 'tmp', 'quick-'))

function run(bin, args) {
  return exec(bin, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
}

async function probe(path, withPackets = false) {
  const streamFields = 'stream=codec_type,codec_name,pix_fmt,width,height,start_time,channels'
  const entries = [streamFields, 'format=duration,bit_rate', ...(withPackets ? ['packet=dts_time,size,pos'] : [])]
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', entries.join(':'), '-of', 'json', path])
  return JSON.parse(stdout)
}

function boxOffsets(data) {
  const offsets = new Map()
  for (const { type, pos } of mp4Boxes(data)) if (!offsets.has(type)) offsets.set(type, pos)
  return offsets
}

// Count both streams' payloads in every sliding one-second decoding window.
function peakKbps(packets) {
  const samples = packets.map(p => [Number(p.dts_time), Number(p.size)]).sort((a, b) => a[0] - b[0])
  let left = 0, bytes = 0, peak = 0
  for (const [time, size] of samples) {
    bytes += size
    while (samples[left][0] <= time - 1) bytes -= samples[left++][1]
    peak = Math.max(peak, bytes)
  }
  return peak * 8 / 1000
}

async function encode(name) {
  const [width, fps, bitrate, maxrate] = clips[name]
  const source = join(films, `${name}.mp4`)
  const prepared = join(stage, `${name}.mp4`)
  const original = await probe(source)
  const audio = original.streams.some(s => s.codec_type === 'audio')
  const isHero = name === 'portfolio-hero-web'
  const frontIndex = audio || startClips.includes(name)
  const gop = audio ? fps : fps * 2
  const resized = `fps=${fps},scale=${width}:-2:flags=lanczos,setsar=1`
  // Rotate the complete loop on a frame boundary. The first decoded frame
  // shows the artwork, and the original opening follows the final shot.
  const cutFrame = Math.round(3.45 * fps)
  const videoArgs = isHero ? [
    '-filter_complex_threads', '2', '-filter_complex',
    `[0:v]${resized},split[main][intro];` +
    `[main]trim=start_frame=${cutFrame},setpts=PTS-STARTPTS[body];` +
    `[intro]trim=end_frame=${cutFrame},setpts=PTS-STARTPTS[opening];` +
    '[body][opening]concat=n=2:v=1:a=0[loop]',
    '-map', '[loop]', '-force_key_frames', '0.5',
  ] : ['-map', '0:v:0', '-vf', resized]
  await run('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-n', '-threads', '2', '-i', source,
    ...videoArgs, ...(audio ? ['-map', '0:a:0', '-ac', '1', '-ar', '32000', '-c:a', 'aac', '-b:a', '36k'] : ['-an']),
    '-c:v', 'libx264', '-threads', '3',
    '-preset', 'slow', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-b:v', `${bitrate}k`,
    '-maxrate', `${maxrate}k`, '-bufsize', '58k', '-x264-params', 'vbv-init=0.5',
    '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0',
    // The front index makes the trailer index redundant. Omitting that trailer
    // also avoids Edge's extra tail range request before the very first frame.
    ...(audio ? ['-bf', '0'] : []), '-movflags',
    frontIndex ? '+delay_moov+frag_keyframe+default_base_moof+global_sidx+skip_trailer' : '+faststart', prepared])
  const [out, data] = await Promise.all([probe(prepared, true), readFile(prepared)])
  const video = out.streams.find(s => s.codec_type === 'video')
  const sound = out.streams.find(s => s.codec_type === 'audio')
  const sourceVideo = original.streams.find(s => s.codec_type === 'video')
  const boxes = boxOffsets(data)
  const avg = Number(out.format.bit_rate) / 1000
  const peak = peakKbps(out.packets)
  if (!(boxes.get('moov') < boxes.get('mdat')) || (frontIndex && !(boxes.get('sidx') < boxes.get('moof')))
      || video?.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p' || video.width !== width
      || Math.abs(video.height - width * sourceVideo.height / sourceVideo.width) > 1
      || Boolean(sound) !== audio || (audio && (sound.codec_name !== 'aac' || sound.channels !== 1))
      || Math.abs(Number(out.format.duration) - Number(original.format.duration)) > 0.15
      || avg > 175 || peak > 220) {
    throw new Error(`Invalid ${name}: ${JSON.stringify(out.streams)}, duration=${out.format.duration}, avg=${avg}, peak=${peak}`)
  }
  await rename(prepared, join(output, `${name}.mp4`))
  console.log(`${name} | ${video.width}x${video.height} | ${Number(out.format.duration).toFixed(2)}s | ${data.length}B | avg ${avg.toFixed(1)}, peak ${peak.toFixed(1)} kbit/s | first mdat ${boxes.get('mdat')}B`)
}

await Promise.all(Array.from({ length: Math.min(names.length, 2) }, async () => {
  while (names.length) await encode(names.shift())
}))
await rmdir(stage)
if (rebuildStarts) await buildInlineStarts()
