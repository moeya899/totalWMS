/* 从 showcase.html 外置：CSP script-src 'self' 不允许内联脚本 */
// 页面本身由服务端按会话 Cookie 把关；这里再兜一次 token 过期的情况。
      (function () {
        fetch('/api/auth/session-status', { credentials: 'same-origin' })
          .then(function (res) { if (res.status === 401) location.replace('/') })
          .catch(function () {})
      })()
