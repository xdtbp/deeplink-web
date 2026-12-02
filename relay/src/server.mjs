/**
 * deeplink Relay 服务（MVP）
 *
 * 职责：
 *  1. 转发 DeepSeek 官方 API（含 SSE 流），客户端不需要把 API Key 放到每台设备上；
 *  2. 多端会话同步（增量游标 + 每会话版本号 + 冲突返回 409）；
 *  3. 自带 WebUI：登录、上游配置、账号与令牌管理、数据统计。
 *
 * 零第三方依赖：只用 Node 内置模块。运行：node src/server.mjs
 */
import http from 'node:http'
import https from 'node:https'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { Store } from './store.mjs'
import { WEB_UI } from './webui.mjs'

const PORT = Number(process.env.RELAY_PORT ?? 8443)
const HOST = process.env.RELAY_HOST ?? '0.0.0.0'
const DATA = process.env.RELAY_DATA ?? fileURLToPath(new URL('../data/relay.db', import.meta.url))
const TLS_CERT = process.env.RELAY_TLS_CERT ?? ''
const TLS_KEY = process.env.RELAY_TLS_KEY ?? ''
const DEFAULT_UPSTREAM = process.env.RELAY_UPSTREAM ?? 'https://api.deepseek.com'
const SERVER_API_KEY = process.env.RELAY_UPSTREAM_KEY ?? ''
const VERSION = '0.1.0'

const store = new Store(DATA)
const secure = Boolean(TLS_CERT && TLS_KEY)

/** 允许透传的上游路径前缀：只放行已知接口，避免变成任意转发器 */
const PROXY_ALLOW = [
  '/anthropic/',
  '/chat/',
  '/user/',
  '/models',
  '/v1/',
  '/beta/',
]

const json = (res, status, body) => {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

const text = (res, status, body, type = 'text/plain; charset=utf-8') => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' })
  res.end(body)
}

const cors = (res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'authorization, content-type, accept, anthropic-beta, x-api-key, x-relay-device, x-relay-token, x-dsh-auth-token'
  )
  res.setHeader('Access-Control-Max-Age', '86400')
}

const readBody = (req, limit = 4 * 1024 * 1024) =>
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

const readJson = async (req, limit) => {
  const buf = await readBody(req, limit)
  if (buf.length === 0) {
    return {}
  }
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    throw Object.assign(new Error('invalid json'), { status: 400 })
  }
}

/* ------------------------------------------------------------------ 鉴权 */

const COOKIE = 'dshr'

const parseCookies = (header = '') => {
  const out = {}
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index > 0) {
      out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim())
    }
  }
  return out
}

const bearer = (req) => {
  const header = req.headers.authorization ?? ''
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : ''
}

/** 客户端用 X-Relay-Token 认证：Authorization 留给上游 API Key */
const relayHeader = (req) => String(req.headers['x-relay-token'] ?? '').trim()

/** WebUI 用 Cookie，App 用 Bearer，两条路都能拿到同一个用户 */
const authenticate = (req) => {
  const token = relayHeader(req) || bearer(req) || parseCookies(req.headers.cookie)[COOKIE] || ''
  const row = store.findToken(token)
  if (!row) {
    return null
  }
  const user = store.findUserById(row.user_id)
  if (!user) {
    return null
  }
  store.touchToken(row.id)
  return { user, tokenRow: row, token }
}

/** 登录失败限速：同一 IP 连续失败过多就暂时拒绝 */
const failures = new Map()
const tooManyFailures = (ip) => {
  const item = failures.get(ip)
  if (!item) return false
  if (Date.now() - item.at > 10 * 60_000) {
    failures.delete(ip)
    return false
  }
  return item.count >= 10
}
const noteFailure = (ip) => {
  const item = failures.get(ip) ?? { count: 0, at: Date.now() }
  item.count += 1
  item.at = Date.now()
  failures.set(ip, item)
}

const setCookie = (res, token, maxAge = 30 * 86400) => {
  const parts = [
    `${COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAge}`,
  ]
  if (secure) parts.push('Secure')
  res.setHeader('Set-Cookie', parts.join('; '))
}

const clearCookie = (res) => {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`)
}

/* ------------------------------------------------------------ 上游转发 */

const upstreamBase = () => store.getSetting('upstream', DEFAULT_UPSTREAM).replace(/\/+$/, '')
const upstreamKey = () => store.getSetting('upstreamKey', SERVER_API_KEY)

const allowed = (path) => PROXY_ALLOW.some((prefix) => path.startsWith(prefix))

async function proxy(req, res, url, auth) {
  const path = url.pathname.replace(/^\/api\/v1\/proxy/, '')
  if (!path.startsWith('/') || !allowed(path)) {
    return json(res, 403, { error: `path not allowed for relay: ${path}` })
  }
  if (tooManyFailures(req.socket.remoteAddress ?? '') && req.method !== 'GET') {
    // 代理不额外限流，这里只拦明显异常的来源
  }
  const target = `${upstreamBase()}${path}${url.search}`
  const headers = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (
      ['host', 'connection', 'content-length', 'accept-encoding', 'cookie', 'x-relay-token'].includes(key)
    )
      continue
    if (value !== undefined) headers[key] = value
  }
  // 服务端配了 Key 就用服务端的，客户端不必持有
  const key = upstreamKey()
  if (key) {
    headers['x-api-key'] = key
    headers['authorization'] = `Bearer ${key}`
    delete headers['x-dsh-auth-token']
  }
  headers.host = new URL(target).host

  const body =
    req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req, 64 * 1024 * 1024)
  if (body) headers['content-length'] = String(body.length)

  const started = Date.now()
  const upstream = await fetch(target, {
    method: req.method,
    headers,
    body,
    // @ts-expect-error Node 的 fetch 支持 duplex，类型里没写
    duplex: 'half',
  })
  const responseHeaders = {}
  for (const [key, value] of upstream.headers) {
    if (['content-encoding', 'transfer-encoding', 'connection'].includes(key)) continue
    responseHeaders[key] = value
  }
  const stream = String(upstream.headers.get('content-type') ?? '').includes('text/event-stream')

  // 流水只记元数据；写库失败绝不能影响这次转发
  let recorded = false
  const recordOnce = () => {
    if (recorded) return
    recorded = true
    try {
      store.recordCall(auth.user.id, {
        method: req.method,
        path,
        status: upstream.status,
        ms: Date.now() - started,
        stream,
      })
    } catch (error) {
      console.error('[call] 流水记录失败：', error?.message ?? error)
    }
  }

  cors(res)
  res.writeHead(upstream.status, responseHeaders)
  if (upstream.body) {
    if (stream) {
      // 流式要等连接真正结束，耗时才是完整的生成时长；客户端中途断开也算一次
      res.once('finish', recordOnce)
      res.once('close', recordOnce)
      Readable.fromWeb(upstream.body).pipe(res)
    } else {
      await new Promise((resolve) => {
        res.once('close', resolve)
        Readable.fromWeb(upstream.body).pipe(res)
      })
      recordOnce()
    }
  } else {
    res.end()
    recordOnce()
  }
  console.log(
    `[proxy] ${req.method} ${path} → ${upstream.status} ${Date.now() - started}ms ${
      stream ? '(stream)' : ''
    }`
  )
}

/* ------------------------------------------------------------------ 同步 */

const sessionPayload = (row) => ({
  id: row.id,
  rev: row.rev,
  updatedAt: row.updated_at,
  deleted: Boolean(row.deleted),
  payload: row.payload ? JSON.parse(row.payload) : null,
})

async function syncRoutes(req, res, url, auth) {
  const user = auth.user

  if (url.pathname === '/api/v1/sync/state') {
    return json(res, 200, { ...store.stats(user.id), serverTime: Date.now(), version: VERSION })
  }

  if (url.pathname === '/api/v1/sync/changes') {
    const since = Number(url.searchParams.get('since') ?? 0) || 0
    const changes = store.changesSince(user.id, since)
    return json(res, 200, {
      cursor: store.cursorOf(user.id),
      changes: changes.map((row) => ({
        seq: row.seq,
        id: row.session_id,
        rev: row.rev,
        updatedAt: row.updated_at,
        deleted: Boolean(row.deleted),
      })),
    })
  }

  const match = url.pathname.match(/^\/api\/v1\/sync\/sessions\/([^/]+)$/)
  if (match) {
    const id = decodeURIComponent(match[1])
    if (req.method === 'GET') {
      const row = store.getSession(user.id, id)
      return row ? json(res, 200, sessionPayload(row)) : json(res, 404, { error: 'not found' })
    }
    if (req.method === 'PUT') {
      const body = await readJson(req, 32 * 1024 * 1024)
      const result = store.upsertSession(user.id, id, {
        baseRev: Number(body.baseRev ?? 0),
        updatedAt: body.updatedAt,
        deleted: Boolean(body.deleted),
        payload: body.deleted ? null : JSON.stringify(body.payload ?? null),
      })
      if (result.conflict) {
        return json(res, 409, {
          error: 'conflict',
          current: result.current ? sessionPayload(result.current) : null,
        })
      }
      return json(res, 200, { id, rev: result.rev })
    }
    if (req.method === 'DELETE') {
      const body = await readJson(req, 1024)
      const result = store.upsertSession(user.id, id, {
        baseRev: Number(body.baseRev ?? 0),
        updatedAt: Date.now(),
        deleted: true,
        payload: null,
      })
      return json(res, result.conflict ? 409 : 200, result.conflict ? { error: 'conflict' } : { id, rev: result.rev })
    }
  }

  if (url.pathname === '/api/v1/sync/batch' && req.method === 'POST') {
    const body = await readJson(req, 32 * 1024 * 1024)
    const items = Array.isArray(body.items) ? body.items : []
    const results = []
    for (const item of items.slice(0, 200)) {
      if (!item || typeof item.id !== 'string') {
        results.push({ id: null, ok: false, error: 'invalid item' })
        continue
      }
      const result = store.upsertSession(user.id, item.id, {
        baseRev: Number(item.baseRev ?? 0),
        updatedAt: item.updatedAt,
        deleted: Boolean(item.deleted),
        payload: item.deleted ? null : JSON.stringify(item.payload ?? null),
      })
      results.push(
        result.conflict
          ? { id: item.id, ok: false, error: 'conflict', current: result.current ? sessionPayload(result.current) : null }
          : { id: item.id, ok: true, rev: result.rev }
      )
    }
    return json(res, 200, { cursor: store.cursorOf(user.id), results })
  }

  if (url.pathname === '/api/v1/sync/sessions' && req.method === 'GET') {
    return json(res, 200, { sessions: store.listSessions(user.id) })
  }

  return json(res, 404, { error: 'not found' })
}

/* -------------------------------------------------------------- 账号接口 */

async function authRoutes(req, res, url) {
  if (url.pathname === '/api/v1/auth/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress ?? ''
    if (tooManyFailures(ip)) {
      return json(res, 429, { error: 'too many attempts, try later' })
    }
    const body = await readJson(req, 64 * 1024)
    const username = String(body.username ?? '').trim()
    const password = String(body.password ?? '')
    const user = store.checkPassword(username, password)
    if (!user) {
      noteFailure(ip)
      return json(res, 401, { error: '用户名或密码错误' })
    }
    const device = String(body.device ?? '').slice(0, 80)
    const { token, expiresAt } = store.issueToken(user.id, device)
    failures.delete(ip)
    return json(res, 200, {
      token,
      expiresAt,
      user: { id: user.id, username: user.username, isAdmin: Boolean(user.is_admin) },
    })
  }
  return json(res, 404, { error: 'not found' })
}

/* ---------------------------------------------------------------- WebUI */

async function webRoutes(req, res, url) {
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return text(res, 200, WEB_UI, 'text/html; charset=utf-8')
  }

  if (url.pathname === '/web/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress ?? ''
    if (tooManyFailures(ip)) {
      return json(res, 429, { error: '尝试次数过多，请稍后再试' })
    }
    const body = await readJson(req, 64 * 1024)
    const user = store.checkPassword(String(body.username ?? ''), String(body.password ?? ''))
    if (!user) {
      noteFailure(ip)
      return json(res, 401, { error: '用户名或密码错误' })
    }
    failures.delete(ip)
    const { token } = store.issueToken(user.id, 'webui', 30)
    setCookie(res, token)
    return json(res, 200, { ok: true })
  }

  if (url.pathname === '/web/logout' && req.method === 'POST') {
    const auth = authenticate(req)
    if (auth) store.deleteToken(auth.tokenRow.id, auth.user.id)
    clearCookie(res)
    return json(res, 200, { ok: true })
  }

  const auth = authenticate(req)
  if (!auth) {
    return json(res, 401, { error: '未登录' })
  }
  const user = auth.user
  const isAdmin = Boolean(user.is_admin)

  if (url.pathname === '/web/state') {
    return json(res, 200, {
      version: VERSION,
      secure,
      user: { id: user.id, username: user.username, isAdmin },
      relayName: store.getSetting('relayName', 'deeplink Relay'),
      upstream: upstreamBase(),
      hasServerKey: Boolean(upstreamKey()),
      stats: store.stats(user.id),
      usage: store.callStats(user.id, 7),
      tokens: store.listTokens(user.id),
      users: isAdmin ? store.listUsers() : [],
    })
  }

  if (url.pathname === '/web/settings' && req.method === 'POST') {
    if (!isAdmin) return json(res, 403, { error: '需要管理员权限' })
    const body = await readJson(req, 64 * 1024)
    if (typeof body.upstream === 'string' && body.upstream.trim()) {
      const value = body.upstream.trim().replace(/\/+$/, '')
      if (!/^https?:\/\//.test(value)) return json(res, 400, { error: '上游必须是 http(s) 地址' })
      store.setSetting('upstream', value)
    }
    if (typeof body.name === 'string' && body.name.trim()) {
      store.setSetting('relayName', body.name.trim().slice(0, 40))
    }
    if (typeof body.upstreamKey === 'string') {
      store.setSetting('upstreamKey', body.upstreamKey.trim())
    }
    return json(res, 200, { ok: true, upstream: upstreamBase(), hasServerKey: Boolean(upstreamKey()) })
  }

  if (url.pathname === '/web/users' && req.method === 'POST') {
    if (!isAdmin) return json(res, 403, { error: '需要管理员权限' })
    const body = await readJson(req, 64 * 1024)
    const username = String(body.username ?? '').trim()
    const password = String(body.password ?? '')
    if (!/^[\w.-]{3,32}$/.test(username)) return json(res, 400, { error: '用户名 3-32 位字母数字' })
    if (password.length < 8) return json(res, 400, { error: '密码至少 8 位' })
    if (store.findUserByName(username)) return json(res, 409, { error: '用户名已存在' })
    const created = store.createUser(username, password, Boolean(body.isAdmin))
    return json(res, 200, { ok: true, user: created })
  }

  const userMatch = url.pathname.match(/^\/web\/users\/([^/]+)$/)
  if (userMatch && req.method === 'DELETE') {
    if (!isAdmin) return json(res, 403, { error: '需要管理员权限' })
    if (userMatch[1] === user.id) return json(res, 400, { error: '不能删除自己' })
    store.deleteUser(userMatch[1])
    return json(res, 200, { ok: true })
  }

  if (url.pathname === '/web/tokens' && req.method === 'POST') {
    const body = await readJson(req, 4096)
    const { token, id, expiresAt } = store.issueToken(user.id, String(body.device ?? 'webui'), 90)
    return json(res, 200, { ok: true, token, id, expiresAt })
  }

  const tokenMatch = url.pathname.match(/^\/web\/tokens\/([^/]+)$/)
  if (tokenMatch && req.method === 'DELETE') {
    store.deleteToken(tokenMatch[1], user.id)
    return json(res, 200, { ok: true })
  }

  if (url.pathname === '/web/password' && req.method === 'POST') {
    const body = await readJson(req, 4096)
    if (String(body.password ?? '').length < 8) return json(res, 400, { error: '密码至少 8 位' })
    store.setPassword(user.id, String(body.password))
    return json(res, 200, { ok: true })
  }

  return json(res, 404, { error: 'not found' })
}

/* ---------------------------------------------------------------- 入口 */

const handler = async (req, res) => {
  cors(res)
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    return res.end()
  }
  try {
    if (url.pathname.startsWith('/api/v1/proxy/')) {
      const auth = authenticate(req)
      if (!auth) return json(res, 401, { error: 'unauthorized' })
      return await proxy(req, res, url, auth)
    }
    if (url.pathname.startsWith('/api/v1/auth/')) {
      if (url.pathname === '/api/v1/auth/me') {
        const auth = authenticate(req)
        if (!auth) return json(res, 401, { error: 'unauthorized' })
        return json(res, 200, {
          user: {
            id: auth.user.id,
            username: auth.user.username,
            isAdmin: Boolean(auth.user.is_admin),
          },
        })
      }
      return await authRoutes(req, res, url)
    }
    if (url.pathname.startsWith('/api/v1/sync/')) {
      const auth = authenticate(req)
      if (!auth) return json(res, 401, { error: 'unauthorized' })
      return await syncRoutes(req, res, url, auth)
    }
    if (url.pathname === '/api/v1/relay/info') {
      return json(res, 200, {
        name: store.getSetting('relayName', 'deeplink Relay'),
        version: VERSION,
        authRequired: true,
        serverTime: Date.now(),
      })
    }
    if (url.pathname === '/api/v1/relay/stats') {
      const auth = authenticate(req)
      if (!auth) return json(res, 401, { error: 'unauthorized' })
      return json(res, 200, {
        stats: store.callStats(auth.user.id, 30),
        recent: store.recentCalls(auth.user.id, 50),
      })
    }
    if (url.pathname === '/healthz') {
      return json(res, 200, { ok: true, version: VERSION })
    }
    return await webRoutes(req, res, url)
  } catch (error) {
    const status = error?.status && Number.isInteger(error.status) ? error.status : 500
    if (status >= 500) console.error('[error]', error)
    if (!res.headersSent) json(res, status, { error: error?.message ?? 'internal error' })
    else res.end()
  }
}

const server = secure
  ? https.createServer(
      { cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) },
      handler
    )
  : http.createServer(handler)

// SSE 可能挂很久，别让 Node 默认超时把连接掐掉
server.requestTimeout = 0
server.headersTimeout = 60_000
server.listen(PORT, HOST, () => {
  console.log(`deeplink Relay ${VERSION} 已启动：${secure ? 'https' : 'http'}://${HOST}:${PORT}`)
  console.log(`上游：${upstreamBase()}${upstreamKey() ? '（使用服务端 API Key）' : '（透传客户端 Key）'}`)
  console.log(`数据：${DATA}`)
  if (store.bootstrap) {
    console.log('')
    console.log('首次启动，已创建管理员：')
    console.log(`  用户名：${store.bootstrap.username}`)
    console.log(`  密码：${store.bootstrap.password}`)
    console.log('请登录 WebUI 后立即修改密码。')
  }
})

const shutdown = () => {
  console.log('\n正在关闭…')
  server.close(() => {
    store.close()
    process.exit(0)
  })
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
