import {
  relayFetch,
  findServer,
  relayFor,
  syncServer,
  fetchRelayInfo,
  useRelay,
  type RelayServer,
} from './relay.js'
import { applyRemoteIndex, applyRemoteSessions, useChatStore } from './chat/store.js'
import { coerceRemoteSession } from './chat/coerceRemote.js'
import { usePendingDelete } from './chat/pendingDelete.js'
import {
  fetchRemoteIndex,
  markSeeded,
  readRevs,
  relayCursor,
  reportSessionDelete,
  writeCursor,
  writeRevs,
} from './syncStore.js'
import * as db from './chat/db.js'
import { log, logError } from './log.js'
import type { Session } from './chat/types.js'

/**
 * 中继同步：会话级 LWW（最后写入者胜），删除优先。
 *
 * 只对「同步服务器」这一台中继同步（设置里可切换，默认第一台）。
 * 若该中继声明了抄写能力（capabilities.chatMirror）且聊天接口也走它，
 * 会话由服务端在代理聊天时自动抄写，客户端首次对齐后不再手动上传。
 */

export { relayCursor }

export type SyncResult = { pulled: number; pushed: number; removed: number; cursor: number }

type ChangesResponse = {
  cursor: number
  changes: { seq: number; id: string; rev: number; updatedAt: number; deleted: boolean }[]
}

/** 服务端自 since 之后有哪些变更；用于「启动时判断要不要提示同步」 */
export const fetchChanges = async (server: RelayServer, since = relayCursor(server.id)) => {
  const response = await relayFetch(server, `/api/v1/sync/changes?since=${since}`)
  if (!response.ok) {
    throw new Error(`同步接口 HTTP ${response.status}`)
  }
  return (await response.json()) as ChangesResponse
}

const loadLocal = async (id: string): Promise<Session | undefined> => {
  const cached = useChatStore.getState().sessionCache[id]
  return cached ?? (await db.loadSession(id))
}

/** 服务端是否声明了聊天抄写能力（结果按服务端缓存，失败不缓存） */
const mirrorCache = new Map<string, boolean>()
const hasChatMirror = async (server: RelayServer): Promise<boolean> => {
  const cached = mirrorCache.get(server.id)
  if (cached !== undefined) {
    return cached
  }
  try {
    const info = await fetchRelayInfo(server.url)
    const supported = info.capabilities?.chatMirror === true
    mirrorCache.set(server.id, supported)
    return supported
  } catch {
    return false
  }
}

/**
 * 与同步服务器做一次同步。
 * 1. 先把离线期间的删除补报；
 * 2. 拉变更：远端删除优先，不看本地是否更新；
 * 3. 推本地更新（服务端会抄写且已对齐时跳过）；
 * 4. 保存新游标。
 */
export const syncWithRelay = async (serverId?: string): Promise<SyncResult> => {
  const store = useChatStore.getState()
  if (!store.ready) {
    return { pulled: 0, pushed: 0, removed: 0, cursor: 0 }
  }
  const server = serverId ? findServer(serverId) : syncServer()
  if (!server) {
    return { pulled: 0, pushed: 0, removed: 0, cursor: 0 }
  }

  const since = relayCursor(server.id)
  const revs = readRevs(server.id)

  // 1. 补报离线删除：成功就从标记里移除，交给下面的 removed 一起删本地
  const confirmedRemoved: string[] = []
  for (const id of [...usePendingDelete.getState().ids]) {
    const result = await reportSessionDelete(id)
    if (result.ok) {
      usePendingDelete.getState().clear(id)
      confirmedRemoved.push(id)
    }
  }

  // 服务器优先模式：只拉索引，正文按需拉
  if (useRelay.getState().serverMode) {
    return syncByIndex(server, confirmedRemoved)
  }

  const remote = await fetchChanges(server, since)

  const incoming: Session[] = []
  const removed: string[] = [...confirmedRemoved]
  let pulled = confirmedRemoved.length

  for (const change of remote.changes) {
    const local = await loadLocal(change.id)
    if (change.deleted) {
      // 删除优先：本地就算更新也删，避免把删掉的会话又推回去
      if (local) {
        removed.push(change.id)
        Reflect.deleteProperty(revs, change.id)
        pulled += 1
      }
      continue
    }
    if (!local || local.updatedAt < change.updatedAt) {
      const response = await relayFetch(server, `/api/v1/sync/sessions/${encodeURIComponent(change.id)}`)
      if (!response.ok) {
        continue
      }
      const body = (await response.json()) as { payload: Session | null; rev: number; updatedAt: number }
      // 服务端 payload 与客户端结构不完全一致（缺消息 id / 思考块用 text / rootMessageId 为 null），
      // 必须先过兼容层再落库，否则拉回来的历史对话整段空白
      const coerced = body.payload ? coerceRemoteSession(body.payload, change.id) : null
      if (coerced) {
        incoming.push({ ...coerced, updatedAt: body.updatedAt })
        revs[change.id] = { rev: body.rev, updatedAt: body.updatedAt }
        pulled += 1
      }
    } else {
      revs[change.id] = { rev: change.rev, updatedAt: change.updatedAt }
    }
  }

  if (incoming.length > 0 || removed.length > 0) {
    await applyRemoteSessions(incoming, removed)
    // 远端确认删除后，本地待删除标记也该清掉，避免列表残留删除线
    for (const id of removed) {
      usePendingDelete.getState().clear(id)
    }
  }

  // 2. 推本地更新（本地有正文且比服务器新的才上传）
  const mirrored = (await hasChatMirror(server)) && relayFor('chat')?.id === server.id
  const pushed = await pushLocalSessions(server, revs, mirrored)

  writeCursor(server.id, remote.cursor)
  writeRevs(server.id, revs)
  const result = { pulled, pushed, removed: removed.length, cursor: remote.cursor }
  log.info('sync', '同步完成', { serverId: server.id, mirrored, ...result })
  return result
}

/**
 * 把本地有正文、且比服务器新的会话推上去；本地已删、服务器还留着的推墓碑。
 * 返回上传成功的条数。
 */
const pushLocalSessions = async (
  server: RelayServer,
  revs: Record<string, { rev: number; updatedAt: number }>,
  mirrored: boolean
): Promise<number> => {
  let pushed = 0
  const pendingIds = new Set(usePendingDelete.getState().ids)
  const localSessions = useChatStore.getState().sessions

  /**
   * 批量推送：一次 /api/v1/sync/batch 带多条会话，避免「逐条 PUT」把限流打爆。
   * 服务端单批上限 500，这里按 400 分片留余量；遇到冲突回退到逐条 PUT 处理。
   */
  type BatchItem = { id: string; baseRev: number; updatedAt: number; deleted?: boolean; payload?: Session }
  type BatchResult = {
    id: string
    ok: boolean
    rev?: number
    updatedAt?: number
    error?: string
    current?: { rev: number; updatedAt: number; payload: Session | null; deleted?: boolean }
  }
  const BATCH = 400
  const conflicts: { item: BatchItem; current: BatchResult['current'] }[] = []

  const sendBatch = async (items: BatchItem[]) => {
    if (!items.length) {
      return
    }
    const response = await relayFetch(server, '/api/v1/sync/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items }),
    })
    if (!response.ok) {
      log.warn('sync', '批量上传失败，回退逐条', { status: response.status, count: items.length })
      for (const item of items) {
        const single = await relayFetch(server, `/api/v1/sync/sessions/${encodeURIComponent(item.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(item),
        })
        if (single.ok) {
          const r = (await single.json()) as { rev: number }
          revs[item.id] = { rev: r.rev, updatedAt: item.updatedAt }
          pushed += 1
        }
      }
      return
    }
    const data = (await response.json()) as { results: BatchResult[] }
    for (const result of data.results ?? []) {
      if (result.ok) {
        revs[result.id] = { rev: result.rev ?? 0, updatedAt: result.updatedAt ?? 0 }
        pushed += 1
      } else if (result.error === 'conflict') {
        const item = items.find((i) => i.id === result.id)
        if (item) {
          conflicts.push({ item, current: result.current })
        }
      }
    }
  }

  let queue: BatchItem[] = []
  for (const summary of localSessions) {
    if (pendingIds.has(summary.id)) {
      continue
    }
    const known = revs[summary.id]
    if (known && summary.updatedAt <= known.updatedAt) {
      continue
    }
    const session = await loadLocal(summary.id)
    if (!session) {
      continue
    }
    queue.push({
      id: session.id,
      baseRev: known?.rev ?? 0,
      updatedAt: session.updatedAt,
      deleted: false,
      payload: session,
    })
    if (queue.length >= BATCH) {
      await sendBatch(queue)
      queue = []
    }
  }
  if (queue.length) {
    await sendBatch(queue)
  }

  // 冲突逐条处理：远端删除优先；远端更新则本地让位；否则用最新 rev 重试一次
  for (const { item, current } of conflicts) {
    if (current?.deleted) {
      await applyRemoteSessions([], [item.id])
      continue
    }
    if (current && current.updatedAt > item.updatedAt && current.payload) {
      await applyRemoteSessions([{ ...current.payload, updatedAt: current.updatedAt }], [])
      revs[item.id] = { rev: current.rev, updatedAt: current.updatedAt }
      continue
    }
    const retry = await relayFetch(server, `/api/v1/sync/sessions/${encodeURIComponent(item.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...item, baseRev: current?.rev ?? 0 }),
    })
    if (retry.ok) {
      const r = (await retry.json()) as { rev: number }
      revs[item.id] = { rev: r.rev, updatedAt: item.updatedAt }
      pushed += 1
    }
  }

  // 本地删掉、服务端还留着的：墓碑也批量推
  const localIds = new Set(useChatStore.getState().sessions.map((item) => item.id))
  const tombstones: BatchItem[] = []
  for (const [id, entry] of Object.entries(revs)) {
    if (localIds.has(id)) {
      continue
    }
    tombstones.push({ id, baseRev: entry.rev, updatedAt: Date.now(), deleted: true })
  }
  for (let i = 0; i < tombstones.length; i += BATCH) {
    const slice = tombstones.slice(i, i + BATCH)
    await sendBatch(slice)
    for (const t of slice) {
      if (!conflicts.some((c) => c.item.id === t.id)) {
        Reflect.deleteProperty(revs, t.id)
      }
    }
    pushed += slice.length
  }

  if (mirrored) {
    markSeeded(server.id)
  }
  return pushed
}

/** 服务器优先模式：只拉索引（标题），正文本地点开时再拉 */
const syncByIndex = async (
  server: RelayServer,
  confirmedRemoved: string[]
): Promise<SyncResult> => {
  const revs = readRevs(server.id)
  const index = await fetchRemoteIndex(server)
  if (!index) {
    const cursor = relayCursor(server.id)
    return { pulled: 0, pushed: 0, removed: confirmedRemoved.length, cursor }
  }

  const summaries: { id: string; title: string; createdAt: number; updatedAt: number; pinned?: boolean }[] = []
  const removed = [...confirmedRemoved]
  for (const entry of index.sessions) {
    if (entry.deleted) {
      removed.push(entry.id)
      Reflect.deleteProperty(revs, entry.id)
      continue
    }
    summaries.push({
      id: entry.id,
      title: entry.title || '',
      createdAt: entry.updatedAt,
      updatedAt: entry.updatedAt,
      // 服务端置顶状态：老服务端没有这个字段，undefined 时由合并逻辑保留本地值
      pinned: entry.pinned,
    })
    revs[entry.id] = { rev: entry.rev, updatedAt: entry.updatedAt }
  }

  await applyRemoteIndex(summaries, removed)
  for (const id of removed) {
    usePendingDelete.getState().clear(id)
  }

  const mirrored = (await hasChatMirror(server)) && relayFor('chat')?.id === server.id
  const pushed = await pushLocalSessions(server, revs, mirrored)

  writeCursor(server.id, index.cursor)
  writeRevs(server.id, revs)
  const result = {
    pulled: summaries.length,
    pushed,
    removed: removed.length,
    cursor: index.cursor,
  }
  log.info('sync', '索引同步完成', { serverId: server.id, ...result })
  return result
}

/** 只同步「同步服务器」（设置里选的那台，默认第一台） */
export const syncAllRelays = async (): Promise<SyncResult[]> => {
  const store = useChatStore.getState()
  if (!store.ready) {
    return []
  }
  const server = syncServer()
  if (!server) {
    return []
  }
  try {
    return [await syncWithRelay(server.id)]
  } catch (error) {
    logError('sync', '中继同步失败', error, { serverId: server.id })
    return []
  }
}

/** 启动检查：同步服务器上有没有比本地更新的变更 */
export const hasRemoteChanges = async (server = syncServer()): Promise<boolean> => {
  if (!server) {
    return false
  }
  try {
    const remote = await fetchChanges(server)
    return remote.changes.some((change) => change.updatedAt > 0)
  } catch {
    return false
  }
}
