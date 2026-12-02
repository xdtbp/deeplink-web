/**
 * 中继服务端存储层：Node 内置 SQLite（node:sqlite），零第三方依赖。
 *
 * 聊天的写入是 IO 密集的，所以：
 *  - 开 WAL，读写不互相阻塞；
 *  - 每个会话的 upsert 与变更流水在同一个事务里，断线不会写出半条记录；
 *  - 变更流水（changes）只追加，用自增 seq 当同步游标，天然支持多端增量拉取。
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,
  username   TEXT NOT NULL UNIQUE,
  pass_hash  TEXT NOT NULL,
  is_admin   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  device     TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  user_id    TEXT NOT NULL,
  id         TEXT NOT NULL,
  rev        INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  deleted    INTEGER NOT NULL DEFAULT 0,
  payload    TEXT,
  PRIMARY KEY (user_id, id)
);

CREATE TABLE IF NOT EXISTS changes (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL,
  session_id TEXT NOT NULL,
  rev        INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_changes_user_seq ON changes(user_id, seq);

CREATE TABLE IF NOT EXISTS calls (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  at     INTEGER NOT NULL,
  method TEXT NOT NULL,
  path   TEXT NOT NULL,
  status INTEGER NOT NULL,
  ms     INTEGER NOT NULL,
  stream INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_calls_user_at ON calls(user_id, at);
`

const now = () => Date.now()
const newId = (prefix) => `${prefix}_${randomBytes(8).toString('hex')}`

const hashPassword = (password) => {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, 64, { N: 1 << 14, r: 8, p: 1 })
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`
}

const verifyPassword = (password, stored) => {
  const [scheme, saltHex, hashHex] = String(stored).split('$')
  if (scheme !== 'scrypt' || !saltHex || !hashHex) {
    return false
  }
  const expected = Buffer.from(hashHex, 'hex')
  const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length, {
    N: 1 << 14,
    r: 8,
    p: 1,
  })
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

const tokenHash = (token) => createHash('sha256').update(token).digest('hex')

export class Store {
  #db

  constructor(file) {
    if (file !== ':memory:') {
      mkdirSync(dirname(file), { recursive: true })
    }
    this.#db = new DatabaseSync(file)
    this.#db.exec('PRAGMA journal_mode = WAL;')
    this.#db.exec('PRAGMA synchronous = NORMAL;')
    this.#db.exec('PRAGMA foreign_keys = ON;')
    this.#db.exec(SCHEMA)
    this.#migrateDefaults()
    // 调用流水只是运维参考，攒久了没意义，启动时顺手清掉 90 天前的
    this.pruneCalls(now() - 90 * 86400_000)
  }

  /** 首次启动：没有管理员就建一个，密码打印在控制台（只打印一次） */
  #migrateDefaults() {
    const count = this.#db.prepare('SELECT COUNT(*) AS n FROM users').get().n
    if (count === 0) {
      const password = randomBytes(9).toString('base64url')
      this.createUser('admin', password, true)
      this.bootstrap = { username: 'admin', password }
    }
  }

  close() {
    this.#db.close()
  }

  /* ------------------------------------------------------------ 用户与令牌 */

  createUser(username, password, isAdmin = false) {
    const id = newId('u')
    this.#db
      .prepare(
        'INSERT INTO users (id, username, pass_hash, is_admin, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(id, username, hashPassword(password), isAdmin ? 1 : 0, now())
    return { id, username, isAdmin }
  }

  findUserByName(username) {
    return this.#db.prepare('SELECT * FROM users WHERE username = ?').get(username) ?? null
  }

  findUserById(id) {
    return this.#db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null
  }

  listUsers() {
    return this.#db
      .prepare('SELECT id, username, is_admin, created_at FROM users ORDER BY created_at')
      .all()
  }

  deleteUser(id) {
    this.#db.exec('BEGIN')
    try {
      this.#db.prepare('DELETE FROM tokens WHERE user_id = ?').run(id)
      this.#db.prepare('DELETE FROM changes WHERE user_id = ?').run(id)
      this.#db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id)
      this.#db.prepare('DELETE FROM calls WHERE user_id = ?').run(id)
      this.#db.prepare('DELETE FROM users WHERE id = ?').run(id)
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  setPassword(userId, password) {
    this.#db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(password), userId)
  }

  checkPassword(username, password) {
    const user = this.findUserByName(username)
    if (!user || !verifyPassword(password, user.pass_hash)) {
      return null
    }
    return user
  }

  /** 登录后发一枚长期令牌；库里只存哈希，泄露数据库也拿不到可用令牌 */
  issueToken(userId, device = '', days = 90) {
    const token = `shr_${randomBytes(24).toString('base64url')}`
    const id = newId('t')
    const created = now()
    this.#db
      .prepare(
        'INSERT INTO tokens (id, user_id, token_hash, device, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(id, userId, tokenHash(token), device.slice(0, 80), created, created + days * 86400_000)
    return { token, id, expiresAt: created + days * 86400_000 }
  }

  findToken(token) {
    if (!token) {
      return null
    }
    const row = this.#db.prepare('SELECT * FROM tokens WHERE token_hash = ?').get(tokenHash(token))
    if (!row) {
      return null
    }
    if (row.expires_at < now()) {
      this.#db.prepare('DELETE FROM tokens WHERE id = ?').run(row.id)
      return null
    }
    return row
  }

  touchToken(id) {
    this.#db.prepare('UPDATE tokens SET last_seen = ? WHERE id = ?').run(now(), id)
  }

  listTokens(userId) {
    return this.#db
      .prepare('SELECT id, device, created_at, expires_at, last_seen FROM tokens WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId)
  }

  deleteToken(id, userId) {
    this.#db.prepare('DELETE FROM tokens WHERE id = ? AND user_id = ?').run(id, userId)
  }

  /* ---------------------------------------------------------------- 配置 */

  getSetting(key, fallback = null) {
    const row = this.#db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
    return row ? row.value : fallback
  }

  setSetting(key, value) {
    this.#db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
  }

  allSettings() {
    const out = {}
    for (const row of this.#db.prepare('SELECT key, value FROM settings').all()) {
      out[row.key] = row.value
    }
    return out
  }

  /* ------------------------------------------------------------ 会话同步 */

  /** 某用户自 since 之后的变更（不含已删掉的流水，但保留 tombstone） */
  changesSince(userId, since = 0, limit = 500) {
    return this.#db
      .prepare(
        `SELECT seq, session_id, rev, updated_at, deleted FROM changes
         WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?`
      )
      .all(userId, since, limit)
  }

  cursorOf(userId) {
    const row = this.#db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM changes WHERE user_id = ?')
      .get(userId)
    return row.seq
  }

  getSession(userId, id) {
    return (
      this.#db.prepare('SELECT * FROM sessions WHERE user_id = ? AND id = ?').get(userId, id) ?? null
    )
  }

  listSessions(userId) {
    return this.#db
      .prepare('SELECT id, rev, updated_at, deleted, LENGTH(payload) AS size FROM sessions WHERE user_id = ? ORDER BY updated_at DESC')
      .all(userId)
  }

  /**
   * 写入一个会话：baseRev 必须等于服务端当前 rev，否则返回冲突（409），
   * 由客户端决定是覆盖、丢弃还是另存一份。
   */
  upsertSession(userId, id, { baseRev, updatedAt, deleted, payload }) {
    const current = this.getSession(userId, id)
    const currentRev = current ? current.rev : 0
    if (baseRev !== currentRev) {
      return { conflict: true, current }
    }
    const rev = currentRev + 1
    const at = Number(updatedAt) || now()
    this.#db.exec('BEGIN')
    try {
      this.#db
        .prepare(
          `INSERT INTO sessions (user_id, id, rev, updated_at, deleted, payload)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, id) DO UPDATE SET
             rev = excluded.rev, updated_at = excluded.updated_at,
             deleted = excluded.deleted, payload = excluded.payload`
        )
        .run(userId, id, rev, at, deleted ? 1 : 0, deleted ? null : (payload ?? null))
      this.#db
        .prepare(
          'INSERT INTO changes (user_id, session_id, rev, updated_at, deleted) VALUES (?, ?, ?, ?, ?)'
        )
        .run(userId, id, rev, at, deleted ? 1 : 0)
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
    return { conflict: false, rev }
  }

  stats(userId) {
    const sessions = this.#db
      .prepare('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(payload)), 0) AS bytes FROM sessions WHERE user_id = ? AND deleted = 0')
      .get(userId)
    const deleted = this.#db
      .prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND deleted = 1')
      .get(userId).n
    return { sessions: sessions.n, bytes: sessions.bytes, deleted, cursor: this.cursorOf(userId) }
  }

  /* ------------------------------------------------------------ 调用流水 */

  /**
   * 记一条调用流水。只留方法、路径（不含 query）、状态码、耗时、是否流式；
   * 请求体、响应体、API Key、聊天内容一律不落库。
   */
  recordCall(userId, { method, path, status, ms, stream }) {
    this.#db
      .prepare(
        'INSERT INTO calls (user_id, at, method, path, status, ms, stream) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        userId,
        now(),
        String(method ?? 'GET').slice(0, 16),
        String(path ?? '').slice(0, 200),
        Number(status) || 0,
        Math.max(0, Math.round(Number(ms) || 0)),
        stream ? 1 : 0
      )
  }

  recentCalls(userId, limit = 50) {
    const n = Math.min(500, Math.max(1, Number(limit) || 50))
    return this.#db
      .prepare(
        'SELECT id, at, method, path, status, ms, stream FROM calls WHERE user_id = ? ORDER BY id DESC LIMIT ?'
      )
      .all(userId, n)
  }

  /** 用量汇总：total/today 是全量，avgMs/byPath/daily 只看最近 days 天 */
  callStats(userId, days = 7) {
    const span = Math.min(365, Math.max(1, Number(days) || 7))
    const dayMs = 86400_000
    // 从「days-1 天前的本地零点」算起，和 daily 的分桶对齐
    const base = new Date()
    base.setHours(0, 0, 0, 0)
    const since = base.getTime() - (span - 1) * dayMs

    const total = this.#db.prepare('SELECT COUNT(*) AS n FROM calls WHERE user_id = ?').get(userId).n
    const today = this.#db
      .prepare(
        `SELECT COUNT(*) AS n FROM calls
         WHERE user_id = ? AND date(at / 1000, 'unixepoch', 'localtime') = date('now', 'localtime')`
      )
      .get(userId).n
    const avgMs = Math.round(
      this.#db
        .prepare('SELECT COALESCE(AVG(ms), 0) AS v FROM calls WHERE user_id = ? AND at >= ?')
        .get(userId, since).v
    )
    const byPath = this.#db
      .prepare(
        `SELECT path, COUNT(*) AS count FROM calls WHERE user_id = ? AND at >= ?
         GROUP BY path ORDER BY count DESC, path LIMIT 10`
      )
      .all(userId, since)

    // 缺的天补 0，前端拿到的就是完整的一条时间轴
    const rows = this.#db
      .prepare(
        `SELECT date(at / 1000, 'unixepoch', 'localtime') AS day, COUNT(*) AS count
         FROM calls WHERE user_id = ? AND at >= ? GROUP BY day`
      )
      .all(userId, since)
    const counts = new Map(rows.map((row) => [row.day, row.count]))
    const daily = []
    for (let i = span - 1; i >= 0; i -= 1) {
      const d = new Date(base.getTime() - i * dayMs)
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      daily.push({ day, count: counts.get(day) ?? 0 })
    }

    return { total, today, avgMs, byPath, daily }
  }

  /** 删除 beforeMs 之前的流水，返回删掉的条数 */
  pruneCalls(beforeMs) {
    return this.#db.prepare('DELETE FROM calls WHERE at < ?').run(Number(beforeMs) || 0).changes
  }
}
