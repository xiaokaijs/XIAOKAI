// Split long H.264 previews at existing keyframes, retaining AAC when present.
// Usage: node scripts/build-inline-starts.mjs (ffprobe on PATH).
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
export const startClips = ['stylized-breakdown-web', 'taptap-first-light', 'portfolio-hero-web', 'escape-pc-demo']
const media = join(root, 'public', 'media')

export function* mp4Boxes(buffer) {
  for (let pos = 0; pos < buffer.length;) {
    if (pos + 8 > buffer.length) throw Error(`Incomplete MP4 box at ${pos}`)
    const type = buffer.toString('ascii', pos + 4, pos + 8)
    const size = buffer.readUInt32BE(pos)
    if (size < 8 || pos + size > buffer.length) throw Error(`Invalid ${type} box at ${pos}`)
    yield { type, pos, size, end: pos + size }
    pos += size
  }
}

// These encodes use a per-track, top-level, version-1 global sidx from FFmpeg.
function readIndex(buffer, box) {
  const p = box.pos
  if (buffer[p + 8] !== 1) throw Error('Expected a version-1 front index')
  const scale = buffer.readUInt32BE(p + 16)
  const count = buffer.readUInt16BE(p + 38)
  if (!scale || box.size !== 40 + count * 12) throw Error('Invalid sidx header')
  const sizes = [], durations = []
  for (let i = 0; i < count; i++) {
    sizes.push(buffer.readUInt32BE(p + 40 + i * 12))
    durations.push(buffer.readUInt32BE(p + 44 + i * 12))
  }
  return { ...box, id: buffer.readUInt32BE(p + 12), scale, sizes, durations }
}

async function probe(file) {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_entries',
    'format=duration:stream=id,codec_type,codec_name,profile', '-of', 'json', file], { windowsHide: true })
  return JSON.parse(stdout)
}

async function makeStart(file, stage) {
  const source = join(media, 'quick', file)
  const [data, info] = await Promise.all([readFile(source), probe(source)])
  const boxes = [...mp4Boxes(data)]
  const first = boxes.findIndex(box => box.type === 'moof')
  const video = info.streams.find(track => track.codec_type === 'video')
  const audio = info.streams.find(track => track.codec_type === 'audio')
  const indices = boxes.slice(0, first).filter(box => box.type === 'sidx').map(box => readIndex(data, box))
  const videoIndex = indices.find(index => index.id === Number(video?.id))
  if (first < 0 || !videoIndex || video.codec_name !== 'h264' ||
      (audio && (audio.codec_name !== 'aac' || audio.profile !== 'LC' || !indices.some(index => index.id === Number(audio.id))))) {
    throw Error(`Unsupported quick encode: ${file}`)
  }
  const moov = boxes.find(box => box.type === 'moov')
  const avc = moov && data.indexOf('avcC', moov.pos)
  if (!moov || avc < moov.pos || avc + 8 > moov.end || data[avc + 4] !== 1) throw Error('Missing AVC configuration')
  const videoCodec = 'avc1.' + data.subarray(avc + 5, avc + 8).toString('hex')
  const mime = `video/mp4; codecs="${videoCodec}${audio ? ',mp4a.40.2' : ''}"`

  const openingSeconds = file === 'escape-pc-demo.mp4' ? 2 : 8
  let ticks = 0, fragments = 0, bytes = 0, firstBuffer = 0
  while (ticks < videoIndex.scale * openingSeconds) {
    const moof = boxes[first + fragments * 2], mdat = boxes[first + fragments * 2 + 1]
    if (moof?.type !== 'moof' || mdat?.type !== 'mdat' ||
        indices.some(index => index.sizes[fragments] !== mdat.end - moof.pos)) throw Error('Invalid fragment boundary')
    ticks += videoIndex.durations[fragments++]
    bytes = mdat.end
    if (file === 'portfolio-hero-web.mp4' && !firstBuffer && ticks >= videoIndex.scale * 4) firstBuffer = bytes
  }
  if (ticks / videoIndex.scale > 10) throw Error('Opening fragments exceed 10 seconds')
  const opening = Buffer.from(data.subarray(0, bytes))
  for (const index of indices) {
    // A full-length sidx would advertise frames outside this small file. Keep
    // its first references and turn the unused references into a valid free box.
    // This preserves the exact original offsets of every moof and mdat.
    const size = 40 + fragments * 12
    const free = index.size - size
    if (free < 8 || index.end + Number(data.readBigUInt64BE(index.pos + 28)) !== boxes[first].pos) throw Error('Invalid front-index offset')
    opening.writeUInt32BE(size, index.pos)
    opening.writeBigUInt64BE(BigInt(boxes[first].pos - (index.pos + size)), index.pos + 28)
    opening.writeUInt16BE(fragments, index.pos + 38)
    opening.fill(0, index.pos + size, index.end)
    opening.writeUInt32BE(free, index.pos + size)
    opening.write('free', index.pos + size + 4, 'ascii')
  }
  const dest = join(stage, file)
  await writeFile(dest, opening)
  const startDuration = Number((await probe(dest)).format.duration)
  if (Math.abs(startDuration - ticks / videoIndex.scale) > 0.08) throw Error(`Invalid start duration for ${file}: ${startDuration}`)
  const duration = Number(info.format.duration)
  if (!(duration > startDuration)) throw Error(`Invalid full duration for ${file}`)
  // A separate small object for each eight seconds avoids a long Range
  // response that can leave an otherwise playable opening stranded.
  const partFolder = join(stage, file.slice(0, -4))
  await mkdir(partFolder)
  const parts = []
  let from = bytes, groupTicks = 0
  for (let i = fragments; i < videoIndex.sizes.length; i++) {
    const moof = boxes[first + i * 2], mdat = boxes[first + i * 2 + 1]
    if (moof?.type !== 'moof' || mdat?.type !== 'mdat' || indices.some(index => index.sizes[i] !== mdat.end - moof.pos)) {
      throw Error('Invalid continuation fragment')
    }
    groupTicks += videoIndex.durations[i]
    if (groupTicks < videoIndex.scale * 8 && i + 1 < videoIndex.sizes.length) continue
    const part = data.subarray(from, mdat.end)
    await writeFile(join(partFolder, `${parts.length + 1}.m4s`), part)
    parts.push(part.length)
    from = mdat.end
    groupTicks = 0
  }
  if (from !== data.length || !parts.length) throw Error(`Incomplete continuation for ${file}`)
  console.log(`${file} | opening ${startDuration}s, ${bytes} bytes | ${parts.length} continuation parts | full ${duration}s`)
  const revision = createHash('sha256').update(data).update(opening).digest('hex').slice(0, 16)
  return { bytes, size: data.length, duration, mime, revision, parts, ...(firstBuffer ? { firstBuffer } : {}) }
}

export async function buildInlineStarts() {
  const output = join(media, 'start'), tmp = join(root, 'tmp')
  await Promise.all([mkdir(tmp, { recursive: true }), mkdir(output, { recursive: true })])
  const stage = await mkdtemp(join(tmp, 'inline-start-'))
  const entries = await Promise.all(startClips.map(async name => {
    const file = `${name}.mp4`
    return [file, await makeStart(file, stage)]
  }))
  const header = '// Generated by scripts/build-inline-starts.mjs. bytes is the next offset in the full quick MP4.\n'
  const rows = entries.map(([file, value]) => `  ${JSON.stringify(file)}: ${JSON.stringify(value)},`)
  await writeFile(join(stage, 'inlineStartData.js'), `${header}export const inlineStartData = {\n${rows.join('\n')}\n}\n`)
  for (const [file, info] of entries) {
    const folder = file.slice(0, -4)
    await mkdir(join(output, folder), { recursive: true })
    for (let i = 1; i <= info.parts.length; i++) {
      await rename(join(stage, folder, `${i}.m4s`), join(output, folder, `${i}.m4s`))
    }
    await rmdir(join(stage, folder))
    await rename(join(stage, file), join(output, file))
  }
  await rename(join(stage, 'inlineStartData.js'), join(root, 'src', 'inlineStartData.js'))
  await rmdir(stage)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildInlineStarts()
