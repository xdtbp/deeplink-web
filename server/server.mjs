/**
 * deeplink-web 服务端（零第三方依赖）
 *
 *  1. 托管 web/dist 静态资源（含 SPA 回退）
 *  2. 同源反向代理 DeepSeek 官方接口，支持 SSE 流式响应，避免浏览器 CORS 问题
 *  3. Harness 账号的浏览器 OAuth PKCE 登录（对应安卓端的 AndroidAuth 桥）
 *  4. 可选：配合 relay/ 提供多端会话同步（由启动脚本单独拉起）
 *
 * 运行：node server/server.mjs
 */
import http from 'node:http'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { randomBytes, createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const DIST = process.env.DS_WEB_DIST ?? path.join(ROOT, 'web', 'dist')
const PORT = Number(process.env.WEB_PORT ?? process.env.PORT ?? 8080)
const HOST = process.env.WEB_HOST ?? '0.0.0.0'
const UPSTREAM = (process.env.DEEPSEEK_UPSTREAM ?? 'https://api.deepseek.com').replace(/\/+$/, '')
const SERVER_KEY = process.env.DEEPSEEK_API_KEY ?? ''
const PLATFORM = (process.env.PLATFORM_ORIGIN ?? 'https://platform.deepseek.com').replace(/\/+$/, '')
const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN ?? '').replace(/\/+$/, '')

/** 版本号唯一来源：仓库根目录 version.json；缺失时回退到 1.0.0 */
const VERSION = (() => {
  try {
    const parsed = JSON.parse(readFileSync(path.join(ROOT, 'version.json'), 'utf8'))
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '1.0.0'
  } catch {
    return '1.0.0'
  }
})()

/** 只代理已知的上游前缀，避免变成任意转发器 */
const PROXY_PREFIXES = ['/anthropic/', '/chat/', '/user/', '/models', '/v1/', '/beta/']

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
}

const json = (res, status, body, extra = {}) => {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...extra,
  })
  res.end(text)
}

const html = (res, status, body) => {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

const redirect = (res, url) => {
  res.writeHead(302, { Location: url, 'Cache-Control': 'no-store' })
  res.end('')
}

const readBody = (req, limit = 64 * 1024 * 1024) =>
  new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })

const timestamp = () => new Date().toISOString().slice(11, 19)
const log = (...args) => console.log(`[${timestamp()}]`, ...args)

/* ------------------------------------------------------------- 版本与更新 */

/**
 * 更新检查：问 GitHub 的 deeplink-web 最新 Release，与本地 version.json 比较。
 *
 * 仓库当前是私有的，需要 GITHUB_TOKEN（repo 读权限）；转为公开后不配也能查。
 * 令牌只从环境变量读，绝不写进仓库或日志。
 */
const UPDATE_REPO = (process.env.WEB_UPDATE_REPO ?? 'xdtbp/deeplink-web').trim()
const ENV_UPDATE_TOKEN = (process.env.GITHUB_TOKEN ?? process.env.WEB_UPDATE_TOKEN ?? '').trim()

/**
 * Windows 上优先复用 git 已保存的 GitHub 凭据（凭据管理器），不落盘、不写日志。
 * 只用于读取私有 Release；环境变量显式指定时不打扰 git。
 */
const readCredentialToken = () => {
  if (process.platform !== 'win32' || ENV_UPDATE_TOKEN) {
    return ''
  }
  try {
    const result = spawnSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    })
    if (result.error || result.status !== 0) {
      return ''
    }
    return (
      result.stdout
        .split(/\r?\n/)
        .find((line) => line.startsWith('password='))
        ?.slice('password='.length)
        .trim() ?? ''
    )
  } catch {
    return ''
  }
}
const UPDATE_TOKEN = ENV_UPDATE_TOKEN || readCredentialToken()
const UPDATE_INTERVAL_MS = Math.max(
  60_000,
  Number(process.env.WEB_UPDATE_INTERVAL_MS ?? 6 * 60 * 60 * 1000) || 6 * 60 * 60 * 1000
)
/** 接口命中缓存的时间窗：设置页点「检查更新」时最多每 5 分钟打一次 GitHub */
const UPDATE_FRESH_MS = 5 * 60 * 1000
const UPDATE_TIMEOUT_MS = 8_000

const versionCore = (value) => String(value).trim().replace(/^v/i, '').split(/[+-]/)[0]
const isPrerelease = (value) => /-(alpha|beta|rc|pre|dev)/i.test(String(value).trim())

/**
 * 语义化版本比较：a > b 正数，a < b 负数，相等 0。
 * 逐段按数字比（1.10 > 1.9），缺段补 0；同核心数字时预发布版更低。
 */
const compareVersion = (a, b) => {
  const left = versionCore(a).split('.').map((part) => Number.parseInt(part, 10) || 0)
  const right = versionCore(b).split('.').map((part) => Number.parseInt(part, 10) || 0)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) {
      return diff
    }
  }
  const preA = isPrerelease(a)
  const preB = isPrerelease(b)
  if (preA === preB) {
    return 0
  }
  return preA ? -1 : 1
}

let updateState = {
  current: VERSION,
  latest: '',
  hasUpdate: false,
  url: '',
  checkedAt: 0,
  error: '',
  repo: UPDATE_REPO,
}
let updateTask = null
/** 控制台只在结果变化时重复打印，避免每 6 小时刷同一条 */
let lastLogKey = ''

const refreshUpdate = async () => {
  if (updateTask) {
    return updateTask
  }
  updateTask = (async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), UPDATE_TIMEOUT_MS)
    try {
      const response = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'deeplink-web',
          ...(UPDATE_TOKEN ? { Authorization: `Bearer ${UPDATE_TOKEN}` } : {}),
        },
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(
          response.status === 404
            ? '仓库暂无 Release 或无权访问（私有仓库请设置 GITHUB_TOKEN）'
            : `HTTP ${response.status}`
        )
      }
      const data = await response.json()
      const tag = typeof data.tag_name === 'string' ? data.tag_name : ''
      const latest = tag.replace(/^v/i, '').trim()
      if (!latest) {
        throw new Error('发行版缺少版本号')
      }
      const hasUpdate = compareVersion(latest, VERSION) > 0
      updateState = {
        current: VERSION,
        latest,
        hasUpdate,
        url:
          typeof data.html_url === 'string' && data.html_url
            ? data.html_url
            : `https://github.com/${UPDATE_REPO}/releases`,
        checkedAt: Date.now(),
        error: '',
        repo: UPDATE_REPO,
      }
      const key = `${latest}:${hasUpdate}`
      if (key !== lastLogKey) {
        if (hasUpdate) {
          log(`发现新版本 v${latest}（当前 v${VERSION}）：${updateState.url}`)
        } else {
          log(`已是最新版本 v${VERSION}（远端 v${latest}）`)
        }
        lastLogKey = key
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      updateState = {
        ...updateState,
        current: VERSION,
        checkedAt: Date.now(),
        error: message,
      }
      if (lastLogKey !== `error:${message}`) {
        log(`检查更新失败：${message}`)
        lastLogKey = `error:${message}`
      }
    } finally {
      clearTimeout(timer)
      updateTask = null
    }
  })()
  return updateTask
}

/* --------------------------------------------------------------- 静态资源 */

const sendFile = (res, file, cache = false) => {
  const ext = path.extname(file).toLowerCase()
  const stat = statSync(file)
  res.writeHead(200, {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': cache ? 'public, max-age=31536000, immutable' : 'no-cache',
  })
  if (res.req?.method === 'HEAD') {
    res.end()
    return
  }
  createReadStream(file).pipe(res)
}

const serveStatic = async (req, res, pathname) => {
  if (!existsSync(DIST)) {
    html(
      res,
      503,
      '<!doctype html><meta charset="utf-8"><title>尚未构建</title>' +
        '<body style="font:16px/1.7 system-ui;padding:48px;text-align:center">' +
        '前端尚未构建。请先执行 <code>pnpm install &amp;&amp; pnpm build</code>（在 web 目录下）。</body>'
    )
    return
  }
  // 解码并阻止路径穿越
  let rel
  try {
    rel = decodeURIComponent(pathname).replace(/^\/+/, '')
  } catch {
    rel = ''
  }
  const target = path.resolve(DIST, rel || 'index.html')
  if (!target.startsWith(path.resolve(DIST) + path.sep) && target !== path.resolve(DIST)) {
    html(res, 403, 'Forbidden')
    return
  }
  try {
    if (existsSync(target) && statSync(target).isFile()) {
      // 带内容哈希的资源可长期缓存，其余每次校验
      sendFile(res, target, /\.[0-9a-f]{8}\./.test(path.basename(target)))
      return
    }
  } catch {
    /* 落到 SPA 回退 */
  }
  const index = path.join(DIST, 'index.html')
  if (existsSync(index)) {
    sendFile(res, index)
  } else {
    html(res, 404, 'Not Found')
  }
}

/* --------------------------------------------------------------- API 代理 */

/** 转发请求头：去掉 hop-by-hop 头，避免带着本机的 host / 长度去上游 */
const forwardHeaders = (req, extra = {}) => {
  const skip = new Set([
    'host',
    'connection',
    'content-length',
    'transfer-encoding',
    'accept-encoding',
    'origin',
    'referer',
    'cookie',
    'x-relay-token',
  ])
  const out = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (!skip.has(key.toLowerCase()) && value !== undefined) {
      out[key] = Array.isArray(value) ? value.join(', ') : value
    }
  }
  return { ...out, ...extra }
}

const proxyApi = async (req, res, pathname) => {
  const target = `${UPSTREAM}${pathname}${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`
  const isStream = req.headers.accept?.includes('text/event-stream') || pathname.includes('/messages')
  const headers = forwardHeaders(req)
  if (SERVER_KEY && !headers.authorization && !headers['x-api-key'] && !headers['x-dsh-auth-token']) {
    headers.authorization = `Bearer ${SERVER_KEY}`
  }
  let body
  try {
    body = await readBody(req)
  } catch (error) {
    json(res, error.status ?? 400, { error: { message: error.message } })
    return
  }
  try {
    log('代理', req.method, pathname, isStream ? '(SSE)' : '')
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
      // Node fetch 不自动解压，避免 br/gzip 双向解码出错
      signal: AbortSignal.timeout(60 * 60 * 1000),
    })
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(upstream.headers.get('x-request-id')
        ? { 'X-Request-Id': upstream.headers.get('x-request-id') }
        : {}),
    })
    if (!upstream.body) {
      res.end()
      return
    }
    Readable.fromWeb(upstream.body).pipe(res)
  } catch (error) {
    log('代理失败', pathname, error.message)
    if (!res.headersSent) {
      json(res, 502, { error: { message: `上游请求失败：${error.message}` } })
    } else {
      res.end()
    }
  }
}

/* --------------------------------------------------------------- 账号 OAuth */

/** 一次登录会话，10 分钟内有效 */
const authSessions = new Map()
/** 登录结果按 sid 暂存，供打开方轮询；避免跨源 postMessage 丢失 */
const authResults = new Map()

const setAuthResult = (sid, payload) => {
  const key = String(sid ?? '').slice(0, 100)
  if (key) authResults.set(key, { ...payload, at: Date.now() })
}

const b64url = (buffer) => Buffer.from(buffer).toString('base64url')
const token = (bytes = 32) => b64url(randomBytes(bytes))
const originOf = (req) => {
  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN
  const host = req.headers['x-forwarded-host'] ?? req.headers.host ?? `127.0.0.1:${PORT}`
  const proto = req.headers['x-forwarded-proto'] ?? 'http'
  return `${proto}://${Array.isArray(host) ? host[0] : host}`
}

/** 平台请求：按安卓端的请求头伪装，并解开 { code, data: { biz_data } } 外壳 */
const platformRequest = async (endpoint, { method = 'GET', body, token: authToken } = {}) => {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    // 与安卓端一致：平台对非常规 UA 会返回 WAF 拦截页
    'User-Agent':
      'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    'x-client-bundle-id': '',
    'x-client-platform': 'web',
    'x-client-version': VERSION,
    'x-client-locale': 'zh_CN',
    'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
    Origin: PLATFORM,
    Referer: `${PLATFORM}/`,
  }
  if (authToken) headers['x-dsh-auth-token'] = authToken
  const response = await fetch(`${PLATFORM}${endpoint}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  })
  const text = await response.text()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`平台返回非 JSON（HTTP ${response.status}）`)
  }
  if (!response.ok) throw new Error(`HTTP ${response.status} ${text.slice(0, 180)}`)
  if (payload.code !== undefined && payload.code !== 0) {
    throw new Error(`平台错误 ${payload.code}${payload.msg ? `：${payload.msg}` : ''}`)
  }
  const data = payload.data ?? {}
  if (data.biz_code) {
    throw new Error(`业务错误 ${data.biz_code}${data.biz_msg ? `：${data.biz_msg}` : ''}`)
  }
  // 平台不同接口把结果放在 data 或 data.biz_data，合并后再取字段，避免漏读 token / 用户资料
  return { ...data, ...(data.biz_data ?? {}) }
}

const wallets = (value) =>
  Array.isArray(value)
    ? value.map((item) => ({
        currency: item.currency ?? 'CNY',
        balance: String(item.balance ?? '0'),
      }))
    : []

/** 拉取头像、昵称、余额，结构与安卓端 DshAuth.loadAccount 一致 */
const loadAccount = async (authToken, exchangeUser) => {
  let profile = null
  try {
    profile = await platformRequest('/auth-api/v0/users/current', { token: authToken })
  } catch {
    profile = exchangeUser ?? null
  }
  let summary = null
  try {
    summary = await platformRequest('/api/v0/users/get_user_summary', { token: authToken })
  } catch {
    /* 余额失败不影响登录 */
  }
  const identity = profile?.id_profile ?? {}
  return {
    // 令牌放进 account，保证 postMessage 与轮询两条通道都能直接取到
    token: authToken,
    status: 'signed-in',
    name: identity.name ?? '',
    avatar: identity.picture ?? '',
    email: profile?.email ?? profile?.mobile ?? '',
    balance: wallets(summary?.normal_wallets),
    bonus: wallets(summary?.bonus_wallets),
  }
}

/** 打开授权页：sid 由前端生成，回调后用 postMessage 把结果交给 opener */
const startAuth = async (req, res, url) => {
  const sid = String(url.searchParams.get('sid') ?? '').slice(0, 100)
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(sid)) {
    json(res, 400, { error: 'invalid sid' })
    return
  }
  // 与安卓端完全一致：授权回调固定落在 127.0.0.1:<端口>/oauth/callback。
  // 平台只放行回环地址，localhost、局域网地址或自定义路径都可能被拒绝。
  // 远程部署时通过 PUBLIC_ORIGIN 指定对外可访问的回调根地址。
  const redirectBase = PUBLIC_ORIGIN || `http://127.0.0.1:${PORT}`
  const deviceId = String(url.searchParams.get('device_id') ?? '').slice(0, 100) || randomUUID()
  const state = token(32)
  const verifier = token(48)
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const redirectUri = `${redirectBase}/oauth/callback`
  // state 本身就是会话键，平台回传时直接用它定位，避免对 state 内容做任何拆解
  authSessions.set(state, { sid, deviceId, state, verifier, redirectUri, at: Date.now() })
  try {
    const init = await platformRequest('/auth-api/v0/dsh/auth_init', {
      method: 'POST',
      body: {
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        redirect_uri: redirectUri,
        locale: 'zh_CN',
        login_source: 'web',
      },
    })
    if (!init.authorize_url) throw new Error('平台未返回 authorize_url')
    log('账号登录：已发起授权', sid.slice(0, 8), redirectUri)
    redirect(res, init.authorize_url)
  } catch (error) {
    authSessions.delete(state)
    json(res, 502, { error: `发起登录失败：${error.message}` })
  }
}

const callbackPage = (payload) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录完成</title>
<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f7f8fa;color:#1a1a1a}
.card{text-align:center;padding:40px} .ok{font-size:48px;color:#4c6ef5}.hint{color:#8a8a8a;font-size:13px}</style></head>
<body><div class="card"><div class="ok">${payload.ok ? '✓' : '!'}</div>
<p>${payload.ok ? '登录成功，正在同步到侧栏…' : `登录失败：${escapeHtml(payload.message ?? '请重试')}`}</p>
<p class="hint">${payload.ok ? '若侧栏未更新，请刷新主页面' : '此窗口会自动关闭'}</p></div>
<script>
  try { window.opener && window.opener.postMessage(${JSON.stringify({
    type: 'dsh-auth-result',
    ...payload,
  }).replace(/</g, '\\u003c')}, '*') } catch (e) {}
  setTimeout(function () { window.close() }, 2500);
</script></body></html>`

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])

const finishAuth = async (req, res, url) => {
  const state = url.searchParams.get('state') ?? ''
  const sid = String(url.searchParams.get('sid') ?? '').slice(0, 100)
  // state 是会话键；旧版曾把 sid 放在 state 前缀里，这里保留兼容读取
  const legacySid = state.includes('.') ? state.slice(0, state.indexOf('.')) : ''
  const key = state || sid || legacySid
  const session = authSessions.get(key)
  authSessions.delete(key)
  const resultSid = session?.sid || sid || legacySid
  log('账号回调', key.slice(0, 8) || '(空)', url.searchParams.get('code') ? '有 code' : '无 code')
  if (!session || Date.now() - session.at > 10 * 60_000) {
    const payload = { ok: false, message: '登录会话已过期，请重试' }
    setAuthResult(resultSid, payload)
    html(res, 400, callbackPage(payload))
    return
  }
  const code = url.searchParams.get('code') ?? ''
  if (!code || state !== session.state) {
    const payload = { ok: false, message: '授权校验失败，请重试' }
    setAuthResult(resultSid, payload)
    html(res, 400, callbackPage(payload))
    return
  }
  try {
    const exchanged = await platformRequest('/auth-api/v0/dsh/auth_exchange', {
      method: 'POST',
      body: {
        code,
        code_verifier: session.verifier,
        redirect_uri: session.redirectUri,
        device_id: session.deviceId ?? randomUUID(),
        device_model: 'desktop-web',
        os_version: process.platform,
      },
    })
    const authToken = exchanged.token
    if (!authToken) throw new Error('平台未返回令牌')
    const account = await loadAccount(authToken, exchanged.user)
    const payload = { ok: true, token: authToken, account }
    setAuthResult(resultSid, payload)
    html(res, 200, callbackPage(payload))
  } catch (error) {
    log('账号登录失败', error.message)
    const payload = { ok: false, message: error.message }
    setAuthResult(resultSid, payload)
    html(res, 502, callbackPage(payload))
  }
}

/* --------------------------------------------------------------- 路由入口 */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', originOf(req))
  const pathname = url.pathname
  res.setHeader('X-Content-Type-Options', 'nosniff')

  if (pathname === '/config.json') {
    json(res, 200, { name: 'deeplink-web', version: VERSION, webAuth: true, apiOrigin: '' })
    return
  }
  if (pathname === '/webauth/start') {
    await startAuth(req, res, url)
    return
  }
  if (pathname === '/oauth/callback' || pathname === '/webauth/callback') {
    await finishAuth(req, res, url)
    return
  }
  if (pathname === '/webauth/result') {
    const sid = String(url.searchParams.get('sid') ?? '').slice(0, 100)
    const result = authResults.get(sid)
    if (!result) {
      json(res, 200, { status: 'pending' })
      return
    }
    if (Date.now() - result.at > 10 * 60_000) {
      authResults.delete(sid)
      json(res, 200, { status: 'pending' })
      return
    }
    authResults.delete(sid)
    json(res, 200, result)
    return
  }
  if (pathname === '/webauth/profile') {
    const authToken = String(req.headers['x-dsh-auth-token'] ?? '')
    if (!authToken) {
      json(res, 401, { status: 'signed-out', message: '缺少令牌' })
      return
    }
    try {
      json(res, 200, await loadAccount(authToken))
    } catch (error) {
      json(res, 502, { status: 'error', message: error.message })
    }
    return
  }
  if (pathname === '/api/v1/app/update') {
    // 缓存 5 分钟：设置页连点几次也只打一次 GitHub
    if (Date.now() - updateState.checkedAt > UPDATE_FRESH_MS) {
      await refreshUpdate()
    }
    json(res, 200, updateState)
    return
  }
  if (pathname.startsWith('/api/') && !pathname.startsWith('/api/v1/proxy')) {
    json(res, 404, { error: { message: '未知接口' } })
    return
  }
  if (PROXY_PREFIXES.some((prefix) => pathname === prefix.replace(/\/$/, '') || pathname.startsWith(prefix))) {
    await proxyApi(req, res, pathname)
    return
  }
  await serveStatic(req, res, pathname)
})

server.on('clientError', (error, socket) => {
  socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
})

server.listen(PORT, HOST, () => {
  log(`deeplink-web 已启动：http://${HOST === '0.0.0.0' ? `127.0.0.1:${PORT}` : `${HOST}:${PORT}`}`)
  log(`静态资源：${DIST}`)
  log(`上游接口：${UPSTREAM}${SERVER_KEY ? '（已配置服务端 API Key）' : ''}`)
  log(`账号登录：${PUBLIC_ORIGIN || '同源回调'}`)
  log(`版本：v${VERSION}；更新源：github.com/${UPDATE_REPO}${UPDATE_TOKEN ? '（已配置令牌）' : ''}`)
  // 启动先查一次，之后每 6 小时一次；失败只记一行日志，不影响服务
  void refreshUpdate()
  const timer = setInterval(() => void refreshUpdate(), UPDATE_INTERVAL_MS)
  timer.unref?.()
})
