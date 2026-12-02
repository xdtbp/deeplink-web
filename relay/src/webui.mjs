/** 自带 WebUI：单文件、无外部依赖，登录后管理上游、账号、令牌，看数据统计 */
export const WEB_UI = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>deeplink Relay</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f7f9;
    --card: #ffffff;
    --border: #e5e7eb;
    --text: #111827;
    --muted: #6b7280;
    --brand: #4d6bfe;
    --danger: #dc2626;
    --ok: #16a34a;
    --radius: 16px;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1115;
      --card: #181b21;
      --border: #2a2f38;
      --text: #e5e7eb;
      --muted: #9ca3af;
      --brand: #7c93ff;
      --danger: #f87171;
      --ok: #4ade80;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100dvh;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    display: flex;
    justify-content: center;
    padding: 24px 16px 48px;
  }
  main { width: 100%; max-width: 880px; }
  h1 { font-size: 20px; margin: 0 0 4px; letter-spacing: .2px; }
  h2 { font-size: 14px; margin: 0 0 12px; color: var(--muted); font-weight: 600; }
  .sub { color: var(--muted); font-size: 12px; margin-bottom: 20px; }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 16px;
    margin-bottom: 14px;
  }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
  .stat { font-size: 22px; font-weight: 600; }
  .stat-label { color: var(--muted); font-size: 12px; }
  label { display: block; font-size: 12px; color: var(--muted); margin: 10px 0 4px; }
  input {
    width: 100%;
    height: 40px;
    padding: 0 12px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    font: inherit;
  }
  input:focus { outline: 2px solid color-mix(in srgb, var(--brand) 40%, transparent); outline-offset: 1px; }
  button {
    height: 40px;
    padding: 0 16px;
    border-radius: 10px;
    border: 1px solid transparent;
    background: var(--brand);
    color: #fff;
    font: inherit;
    font-weight: 500;
    cursor: pointer;
  }
  button.ghost { background: transparent; border-color: var(--border); color: var(--text); }
  button.danger { background: transparent; border-color: var(--border); color: var(--danger); }
  button:disabled { opacity: .5; cursor: default; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .row > .grow { flex: 1; min-width: 0; }
  .list { display: flex; flex-direction: column; gap: 8px; }
  .item {
    display: flex; align-items: center; gap: 10px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 12px;
  }
  .item .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .item .meta { color: var(--muted); font-size: 12px; }
  .pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: color-mix(in srgb, var(--brand) 14%, transparent); color: var(--brand); }
  .toast {
    position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
    background: var(--card); border: 1px solid var(--border); border-radius: 999px;
    padding: 8px 16px; box-shadow: 0 8px 24px rgba(0,0,0,.12);
    opacity: 0; transition: opacity .2s; pointer-events: none;
  }
  .toast.show { opacity: 1; }
  .hidden { display: none !important; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .token { word-break: break-all; background: var(--bg); padding: 10px; border-radius: 10px; border: 1px dashed var(--border); }
  .call {
    display: grid;
    grid-template-columns: 74px 46px 1fr auto;
    gap: 10px;
    align-items: center;
    font-size: 12px;
  }
  .call .at, .call .ms { color: var(--muted); font-variant-numeric: tabular-nums; }
  .call .method { color: var(--muted); }
  .call .path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .call .bad { color: var(--danger); }
  .empty { color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<main>
  <h1>deeplink Relay</h1>
  <div class="sub" id="sub">连接中…</div>

  <section id="login" class="card hidden">
    <h2>登录</h2>
    <label for="u">用户名</label>
    <input id="u" autocomplete="username" />
    <label for="p">密码</label>
    <input id="p" type="password" autocomplete="current-password" />
    <div class="row" style="margin-top:14px">
      <button id="loginBtn" class="grow">登录</button>
    </div>
  </section>

  <section id="dash" class="hidden">
    <div class="card">
      <div class="row">
        <div class="grow"><h2 style="margin:0">概览</h2></div>
        <button class="ghost" id="logout">退出</button>
      </div>
      <div class="grid" style="margin-top:12px">
        <div><div class="stat" id="sSessions">-</div><div class="stat-label">会话</div></div>
        <div><div class="stat" id="sBytes">-</div><div class="stat-label">数据量</div></div>
        <div><div class="stat" id="sCursor">-</div><div class="stat-label">同步游标</div></div>
        <div><div class="stat" id="sVersion">-</div><div class="stat-label">版本</div></div>
      </div>
    </div>

    <div class="card">
      <div class="row">
        <div class="grow"><h2 style="margin:0">用量</h2></div>
        <span class="empty" id="uHint">每 5 秒刷新</span>
      </div>
      <div class="grid" style="margin-top:12px">
        <div><div class="stat" id="uTotal">-</div><div class="stat-label">总调用</div></div>
        <div><div class="stat" id="uToday">-</div><div class="stat-label">今日调用</div></div>
        <div><div class="stat" id="uAvg">-</div><div class="stat-label">平均耗时</div></div>
        <div><div class="stat" id="uSessions">-</div><div class="stat-label">会话数</div></div>
      </div>
      <h2 style="margin:16px 0 8px">最近调用</h2>
      <div class="list" id="callList"></div>
    </div>

    <div class="card">
      <h2>上游 API</h2>
      <label for="relayName">中继显示名称（客户端里用它区分多台中继）</label>
      <input id="relayName" placeholder="例如：家里 NAS" />
      <label for="upstream">地址</label>
      <input id="upstream" placeholder="https://api.deepseek.com" />
      <label for="upstreamKey">服务端 API Key（留空则透传客户端自带的）</label>
      <input id="upstreamKey" type="password" placeholder="sk-…" />
      <div class="row" style="margin-top:12px">
        <button id="saveUpstream">保存</button>
        <span class="meta" id="keyState"></span>
      </div>
    </div>

    <div class="card" id="usersCard">
      <h2>账号</h2>
      <div class="list" id="userList"></div>
      <label for="nu">新账号用户名</label>
      <input id="nu" placeholder="3-32 位字母数字" />
      <label for="np">初始密码（至少 8 位）</label>
      <input id="np" type="password" />
      <div class="row" style="margin-top:12px">
        <button id="addUser">添加账号</button>
      </div>
    </div>

    <div class="card">
      <h2>我的令牌</h2>
      <div class="list" id="tokenList"></div>
      <div class="row" style="margin-top:12px">
        <button id="newToken">生成令牌</button>
      </div>
      <div id="tokenOut" class="hidden" style="margin-top:12px">
        <div class="meta" style="margin-bottom:6px">只显示一次，请立刻复制到设备上：</div>
        <div class="token" id="tokenText"></div>
      </div>
    </div>

    <div class="card">
      <h2>修改密码</h2>
      <label for="cp">新密码（至少 8 位）</label>
      <input id="cp" type="password" />
      <div class="row" style="margin-top:12px"><button id="changePass">修改</button></div>
    </div>
  </section>
</main>
<div class="toast" id="toast"></div>
<script>
const $ = (id) => document.getElementById(id)
let state = null

const toast = (msg) => {
  const el = $('toast')
  el.textContent = msg
  el.classList.add('show')
  clearTimeout(el._t)
  el._t = setTimeout(() => el.classList.remove('show'), 1800)
}

const api = async (path, options = {}) => {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...options,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status))
  return data
}

const bytes = (n) => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n > 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B'
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const fmtMs = (n) => n >= 1000 ? (n / 1000).toFixed(2) + ' s' : Math.round(n || 0) + ' ms'
const clock = (at) => {
  const d = new Date(at)
  const p = (v) => String(v).padStart(2, '0')
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

let usage = null

const renderUsage = () => {
  if (!usage) return
  const s = usage.stats || {}
  $('uTotal').textContent = s.total ?? 0
  $('uToday').textContent = s.today ?? 0
  $('uAvg').textContent = s.total ? fmtMs(s.avgMs) : '-'
  $('uSessions').textContent = state ? state.stats.sessions : '-'

  const list = $('callList')
  const rows = usage.recent || []
  list.innerHTML = ''
  if (!rows.length) {
    const empty = document.createElement('div')
    empty.className = 'empty'
    empty.textContent = '暂无记录'
    list.appendChild(empty)
    return
  }
  for (const c of rows) {
    const row = document.createElement('div')
    row.className = 'item call'
    row.innerHTML =
      '<span class="at">' + clock(c.at) + '</span>' +
      '<span class="method">' + esc(c.method) + '</span>' +
      '<span class="path" title="' + esc(c.path) + '">' + esc(c.path) +
        (c.stream ? ' <span class="pill">流</span>' : '') + '</span>' +
      '<span class="ms"><span class="' + (c.status >= 400 ? 'bad' : '') + '">' + c.status + '</span> · ' + fmtMs(c.ms) + '</span>'
    list.appendChild(row)
  }
}

// 每 5 秒拉一次用量；页面在后台时不打扰服务器
const pollUsage = async () => {
  if (document.hidden || !state) return
  try {
    usage = await api('/api/v1/relay/stats')
    renderUsage()
  } catch (error) {
    // 轮询失败静默处理，下一轮再试
  }
}
setInterval(pollUsage, 5000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) pollUsage() })

const render = () => {
  const s = state
  $('sub').textContent = '已登录：' + s.user.username + (s.user.isAdmin ? '（管理员）' : '') + ' · ' + (s.secure ? 'HTTPS' : 'HTTP')
  $('sSessions').textContent = s.stats.sessions
  $('sBytes').textContent = bytes(s.stats.bytes)
  $('sCursor').textContent = s.stats.cursor
  $('sVersion').textContent = s.version
  $('relayName').value = s.relayName || ''
  $('upstream').value = s.upstream
  $('keyState').textContent = s.hasServerKey ? '已配置服务端 Key' : '未配置，透传客户端 Key'
  $('usersCard').classList.toggle('hidden', !s.user.isAdmin)

  $('userList').innerHTML = ''
  for (const u of s.users || []) {
    const row = document.createElement('div')
    row.className = 'item'
    row.innerHTML = '<span class="name">' + u.username + (u.is_admin ? ' <span class="pill">管理员</span>' : '') + '</span>'
    if (u.id !== s.user.id) {
      const del = document.createElement('button')
      del.className = 'danger'
      del.textContent = '删除'
      del.onclick = async () => {
        if (!confirm('删除账号 ' + u.username + ' 及其全部会话？')) return
        await api('/web/users/' + u.id, { method: 'DELETE' })
        await load()
        toast('已删除')
      }
      row.appendChild(del)
    }
    $('userList').appendChild(row)
  }

  $('tokenList').innerHTML = ''
  for (const t of s.tokens) {
    const row = document.createElement('div')
    row.className = 'item'
    row.innerHTML =
      '<span class="name">' + (t.device || '未命名设备') + '</span>' +
      '<span class="meta">' + new Date(t.created_at).toLocaleString() + '</span>'
    const del = document.createElement('button')
    del.className = 'danger'
    del.textContent = '吊销'
    del.onclick = async () => {
      await api('/web/tokens/' + t.id, { method: 'DELETE' })
      await load()
      toast('已吊销')
    }
    row.appendChild(del)
    $('tokenList').appendChild(row)
  }

  // /web/state 里带了 7 天用量，先渲染出来，最近调用等第一次轮询补上
  if (!usage) usage = { stats: s.usage, recent: [] }
  renderUsage()
}

const load = async () => {
  try {
    state = await api('/web/state')
    $('login').classList.add('hidden')
    $('dash').classList.remove('hidden')
    render()
    pollUsage()
  } catch (error) {
    usage = null
    $('login').classList.remove('hidden')
    $('dash').classList.add('hidden')
    $('sub').textContent = '未登录'
  }
}

$('loginBtn').onclick = async () => {
  try {
    await api('/web/login', { method: 'POST', body: JSON.stringify({ username: $('u').value, password: $('p').value }) })
    await load()
  } catch (error) { toast(error.message) }
}
$('p').onkeydown = (e) => { if (e.key === 'Enter') $('loginBtn').click() }
$('logout').onclick = async () => { await api('/web/logout', { method: 'POST' }); usage = null; await load() }

$('saveUpstream').onclick = async () => {
  try {
    await api('/web/settings', { method: 'POST', body: JSON.stringify({ name: $('relayName').value, upstream: $('upstream').value, upstreamKey: $('upstreamKey').value }) })
    $('upstreamKey').value = ''
    await load()
    toast('已保存')
  } catch (error) { toast(error.message) }
}

$('addUser').onclick = async () => {
  try {
    await api('/web/users', { method: 'POST', body: JSON.stringify({ username: $('nu').value, password: $('np').value }) })
    $('nu').value = ''; $('np').value = ''
    await load(); toast('已添加')
  } catch (error) { toast(error.message) }
}

$('newToken').onclick = async () => {
  try {
    const data = await api('/web/tokens', { method: 'POST', body: JSON.stringify({ device: prompt('设备名称', '新设备') || 'device' }) })
    $('tokenOut').classList.remove('hidden')
    $('tokenText').textContent = data.token
    await navigator.clipboard?.writeText(data.token).catch(() => {})
    await load(); toast('已生成并复制')
  } catch (error) { toast(error.message) }
}

$('changePass').onclick = async () => {
  try {
    await api('/web/password', { method: 'POST', body: JSON.stringify({ password: $('cp').value }) })
    $('cp').value = ''; toast('密码已修改')
  } catch (error) { toast(error.message) }
}

load()
</script>
</body>
</html>`
