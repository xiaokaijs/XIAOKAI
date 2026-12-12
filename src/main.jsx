import { startBootIntro } from './heroVideo.js'

const intro = document.getElementById('boot-intro')
let dismissIntro = () => intro?.remove()
try {
  dismissIntro = startBootIntro()
} catch {
  // The static introduction and links remain usable on older browsers.
}

// This entry can show motion while React and the full portfolio are in transit.
import('./mountPortfolio.jsx').then(({ mountPortfolio }) => mountPortfolio(dismissIntro)).catch(() => {
  const message = document.getElementById('boot-status')
  if (message) message.textContent = '作品集页面暂时无法加载，可以直接看视频、下载简历或重试。'
  const retry = document.getElementById('boot-retry')
  if (retry) retry.hidden = false
})
