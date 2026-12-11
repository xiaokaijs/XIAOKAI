// Stable URLs allow the browser to reuse video ranges across visits. The HD
// file itself is linked from the caption and is never the inline player source.
export function videoSource(path, policy) {
  const folder = policy.compact || policy.limited ? 'mobile' : 'stream'
  return path.replace('/media/films/', `/media/${folder}/`)
}
