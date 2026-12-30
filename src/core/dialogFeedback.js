// 全局提示/警告的统一触觉反馈：不依赖图片、音频文件或第三方库。
// 仅在浏览器事件处理里调用；测试/Node 环境无 document/AudioContext 时安全空操作。

export function shakeDialog (el) {
  if (!el || typeof el.animate !== 'function') return
  try {
    el.animate([
      { transform: 'translate(-50%, -50%) translateX(0)' },
      { transform: 'translate(-50%, -50%) translateX(-7px)' },
      { transform: 'translate(-50%, -50%) translateX(7px)' },
      { transform: 'translate(-50%, -50%) translateX(-5px)' },
      { transform: 'translate(-50%, -50%) translateX(5px)' },
      { transform: 'translate(-50%, -50%) translateX(0)' }
    ], { duration: 320, easing: 'ease-in-out' })
  } catch {}
}

let audioCtx = null

/** 短促的双脉冲警告音；由用户交互触发，浏览器自动播放策略允许。 */
export function playWarningTone () {
  try {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext
    if (!AC) return
    if (!audioCtx) audioCtx = new AC()
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {})
    const now = audioCtx.currentTime
    const osc = audioCtx.createOscillator()
    const gain = audioCtx.createGain()
    osc.type = 'square'
    osc.frequency.setValueAtTime(880, now)
    osc.frequency.setValueAtTime(660, now + 0.085)
    gain.gain.setValueAtTime(0.0001, now)
    gain.gain.linearRampToValueAtTime(0.11, now + 0.012)
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.17)
    osc.connect(gain)
    gain.connect(audioCtx.destination)
    osc.start(now)
    osc.stop(now + 0.18)
  } catch {}
}
