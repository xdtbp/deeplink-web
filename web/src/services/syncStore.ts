import { relayFetch, syncServer, type RelayServer } from './relay.js'
import type { Session } from './chat/types.js'
import { coerceRemoteSession } from './chat/coerceRemote.js'
import { log } from './log.js'

/**
 * 同步的本地状态（游标 / rev / 已对齐标记）与「删除上报」。
 *
 * 单独成模块是为了避免 store ↔ relaySync 循环依赖：
 * store 删除会话时只需要「上报」这一件事，不需要整包同步逻辑。
 */

const cursorKey = (id: string) => `chat-demo:relay-cursor:${id}`
const revsKey = (id: string) => `chat-demo:relay-revs:${id}`
const seededKey = (id: string) => `chat-demo:relay-seeded:${id}`

export type RevEntry = { rev: number; updatedAt: number }
export type RevMap = Record<string, RevEntry>

export const readJson = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

export const writeJson = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // 配额满时忽略
  }
}

export const relayCursor = (serverId: string): number => readJson<number>(cursorKey(serverId), 0)
export const writeCursor = (serverId: string, cursor: number) =>
  writeJson(cursorKey(serverId), cursor)
export const readRevs = (serverId: string): RevMap => readJson<RevMap>(revsKey(serverId), {})
export const writeRevs = (serverId: string, revs: RevMap) => writeJson(revsKey(serverId), revs)
export const isSeeded = (serverId: string): boolean => readJson<boolean>(seededKey(serverId), false)
export const markSeeded = (serverId: string) => writeJson(seededKey(serverId), true)

/**
 * 立即把一次删除上报给同步服务器。
 * - 没配同步服务器：视为成功（不需要同步，直接删本地）
 * - 404：服务端本来就没有，也算成功
 * - 网络异常：返回 offline，调用方改为本地标记
 */
export const reportSessionDelete = async (
  id: string
): Promise<{ ok: boolean; offline: boolean }> => {
  const server: RelayServer | null = syncServer()
  if (!server) {
    return { ok: true, offline: false }
  }
  const revs = readRevs(server.id)
  const entry = revs[id]
  try {
    const response = await relayFetch(server, `/api/v1/sync/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseRev: entry?.rev ?? 0 }),
    })
    if (response.ok || response.status === 404) {
      if (entry) {
        Reflect.deleteProperty(revs, id)
        writeRevs(server.id, revs)
      }
      return { ok: true, offline: false }
    }
    log.warn('sync', '删除上报被拒绝', { id, status: response.status })
    return { ok: false, offline: false }
  } catch (error) {
    log.warn('sync', '删除上报时无法连接同步服务器', { id, error: String(error) })
    return { ok: false, offline: true }
  }
}

/**
 * 置顶状态上报。
 * 服务器会持久化 sessions.pinned，另一台设备通过索引同步拿到；
 * 失败只记日志，本地已经先生效，等下次操作/同步再对齐。
 */
export const reportSessionPin = async (id: string, pinned: boolean): Promise<boolean> => {
  const server: RelayServer | null = syncServer()
  if (!server) {
    return false
  }
  try {
    const response = await relayFetch(server, `/web/chats/${encodeURIComponent(id)}/pin`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned }),
    })
    if (!response.ok) {
      log.warn('sync', '置顶上报被拒绝', { id, pinned, status: response.status })
      return false
    }
    return true
  } catch (error) {
    log.warn('sync', '置顶上报失败', { id, pinned, error: String(error) })
    return false
  }
}

/** 索引同步：只拿侧边栏摘要，不含正文 */
export type RemoteIndexEntry = {
  id: string
  title: string
  rev: number
  updatedAt: number
  deleted: boolean
  size: number
  /** 置顶标记；老版本服务端不返回该字段，视为 undefined（保留本地值） */
  pinned?: boolean
}

export const fetchRemoteIndex = async (
  server: RelayServer
): Promise<{ sessions: RemoteIndexEntry[]; cursor: number } | null> => {
  try {
    const response = await relayFetch(server, '/api/v1/sync/index')
    if (!response.ok) {
      log.warn('sync', '索引同步被拒绝', { status: response.status })
      return null
    }
    const body = (await response.json()) as {
      sessions?: RemoteIndexEntry[]
      cursor?: number
    }
    return { sessions: body.sessions ?? [], cursor: body.cursor ?? 0 }
  } catch (error) {
    log.warn('sync', '索引同步失败', { error: String(error) })
    return null
  }
}

/**
 * 按需拉取单个会话的正文（服务器优先模式下点开对话时用）。
 * 顺带记下 rev，之后 push 才有正确的基线。
 */
export const fetchRemoteSession = async (id: string): Promise<Session | null> => {
  const server = syncServer()
  if (!server) {
    return null
  }
  try {
    const response = await relayFetch(server, `/api/v1/sync/sessions/${encodeURIComponent(id)}`)
    if (!response.ok) {
      return null
    }
    const body = (await response.json()) as {
      payload?: Session | null
      rev?: number
      updatedAt?: number
      deleted?: boolean
    }
    if (body.deleted || !body.payload) {
      return null
    }
    const session = coerceRemoteSession(body.payload, id)
    if (!session) {
      return null
    }
    const updatedAt = body.updatedAt ?? session.updatedAt
    const revs = readRevs(server.id)
    revs[id] = { rev: body.rev ?? 1, updatedAt }
    writeRevs(server.id, revs)
    return { ...session, updatedAt }
  } catch (error) {
    log.warn('sync', '拉取会话正文失败', { id, error: String(error) })
    return null
  }
}
