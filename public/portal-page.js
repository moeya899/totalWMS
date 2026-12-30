/* 从 portal.html 外置：CSP script-src 'self' 不允许内联脚本 */
      const rowsEl = document.getElementById('rows')
      const msgEl = document.getElementById('msg')
      const nameEl = document.getElementById('name')
      const urlEl = document.getElementById('url')
      const addBtn = document.getElementById('add')
      let items = []

      function say (text, isError) {
        msgEl.textContent = text || ''
        msgEl.className = isError ? 'msg error' : 'msg'
      }

      async function call (method, path, body) {
        const res = await fetch('/api' + path, {
          method,
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {})
        })
        let data = {}
        try { data = await res.json() } catch {}
        if (!res.ok) {
          const err = new Error(data.error || ('HTTP ' + res.status))
          err.status = res.status
          throw err
        }
        return data
      }

      // 只用 textContent / setAttribute 拼 DOM：项目名称与链接都是用户填的，绝不拼进 HTML。
      function render () {
        rowsEl.textContent = ''
        items.forEach((it, i) => {
          const tr = document.createElement('tr')

          const no = document.createElement('td')
          no.className = 'no'
          no.textContent = String(i + 1)

          const nameTd = document.createElement('td')
          const a = document.createElement('a')
          a.href = it.url
          a.textContent = it.name
          a.target = '_blank'
          a.rel = 'noopener noreferrer'
          nameTd.appendChild(a)

          const op = document.createElement('td')
          op.className = 'op'
          const del = document.createElement('button')
          del.type = 'button'
          del.className = 'btn danger'
          del.textContent = '删除'
          // 只剩一行时不能删：界面置灰，服务端也会再拦一次
          del.disabled = items.length <= 1
          del.title = items.length <= 1 ? '至少保留一行' : '删除该项目'
          del.addEventListener('click', () => remove(it.id, it.name))
          op.appendChild(del)

          tr.appendChild(no)
          tr.appendChild(nameTd)
          tr.appendChild(op)
          rowsEl.appendChild(tr)
        })
      }

      async function load () {
        try {
          const out = await call('GET', '/portal/items')
          items = out.items || []
          render()
          say('')
        } catch (e) {
          if (e.status === 401) { location.replace('/'); return }
          say(e.message || '读取项目清单失败', true)
        }
      }

      async function add () {
        const name = nameEl.value.trim()
        const url = urlEl.value.trim()
        if (!name) { say('请填写项目名称', true); nameEl.focus(); return }
        if (!url) { say('请填写链接地址', true); urlEl.focus(); return }
        if (!/^https?:\/\//i.test(url) && !url.startsWith('/')) {
          say('链接地址必须以 http://、https:// 或 / 开头', true)
          urlEl.focus()
          return
        }
        addBtn.disabled = true
        try {
          await call('POST', '/portal/items', { name, url })
          nameEl.value = ''
          urlEl.value = ''
          await load()
          say('已增加一行')
        } catch (e) {
          if (e.status === 401) { location.replace('/'); return }
          say(e.message || '增加失败', true)
        } finally {
          addBtn.disabled = false
        }
      }

      async function remove (id, name) {
        const yes = await askDelete(name)
        if (!yes) { say('已取消删除'); return }
        try {
          await call('DELETE', '/portal/items/' + id)
          await load()
          say('已删除「' + name + '」')
        } catch (e) {
          if (e.status === 401) { location.replace('/'); return }
          say(e.message || '删除失败', true)
          await load()
        }
      }

      // 删除确认框：返回 Promise<boolean>，点「取消」或遮罩都算取消
      const confirmEl = document.getElementById('confirm')
      let confirmResolve = null
      function askDelete (name) {
        document.getElementById('confirm-name').textContent = name
        confirmEl.hidden = false
        document.getElementById('confirm-no').focus()
        return new Promise(resolve => { confirmResolve = resolve })
      }
      function closeAsk (ok) {
        confirmEl.hidden = true
        const r = confirmResolve
        confirmResolve = null
        if (r) r(ok)
      }
      document.getElementById('confirm-yes').addEventListener('click', () => closeAsk(true))
      document.getElementById('confirm-no').addEventListener('click', () => closeAsk(false))
      confirmEl.addEventListener('click', e => { if (e.target === confirmEl) closeAsk(false) })
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && !confirmEl.hidden) closeAsk(false) })

      addBtn.addEventListener('click', add)
      nameEl.addEventListener('keyup', e => { if (e.key === 'Enter') add() })
      urlEl.addEventListener('keyup', e => { if (e.key === 'Enter') add() })

      document.getElementById('logout').addEventListener('click', async e => {
        e.preventDefault()
        try { await call('POST', '/auth/logout') } catch {}
        location.replace('/')
      })

      // 未登录直接打开本页：页面本身由服务端按会话 Cookie 把关，这里再兜一次（token 过期）。
      load()
