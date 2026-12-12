import { Component, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import App from './App.jsx'

function LoadError() {
  return <main className="boot-fallback">
    <h1>施凯峰 XIAOKAI</h1>
    <p>游戏开发 · 技术美术 · UE5 / Unity</p>
    <p>页面暂时无法加载，可刷新重试，或直接查看作品和简历。</p>
    <a href="https://space.bilibili.com/319496344" target="_blank" rel="noreferrer">Bilibili 作品视频 ↗</a>
    <a href={`${import.meta.env.BASE_URL}media/shi-kaifeng-resume.pdf`}>下载个人简历</a>
    <a href={window.location.href}>重新加载页面</a>
    <small>联系邮箱 3126976394@qq.com</small>
  </main>
}
class PortfolioBoundary extends Component {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch() { this.props.dismissIntro() }
  render() { return this.state.failed ? <LoadError /> : this.props.children }
}

export function mountPortfolio(dismissIntro) {
  createRoot(document.getElementById('root')).render(
    <StrictMode>
      <PortfolioBoundary dismissIntro={dismissIntro}><App onHeroReady={dismissIntro} /></PortfolioBoundary>
    </StrictMode>,
  )
}
