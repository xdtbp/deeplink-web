import { relayFetch, type RelayServer } from './relay.js'

/**
 * 中继 v2.8.0 的整库导出接口。
 * 一页 50 条，正文与附件票据一起返回，避免“索引 + 逐条正文 + 逐附件签票”几千次请求。
 */
export type SyncExportFile = {
  id: string
  url?: string
  /** false 表示归档里没有原件，不要重试下载 */
  archived?: boolean
  name?: string
  mime?: string
  size?: number
  isImage?: boolean
}

export type SyncExportItem = {
  id: string
  rev: number
  updatedAt: number
  deleted: boolean
  payload: unknown
  files: SyncExportFile[]
}

export type SyncExportPage =
  | {
      ok: true
      items: SyncExportItem[]
      cursor: number
      hasMore: boolean
      total: number
    }
  | {
      ok: false
      /** 老中继没有这个接口，调用方退回索引 + 逐条正文 */
      unsupported?: boolean
      status?: number
    }

const number = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

const normalizeFile = (raw: unknown): SyncExportFile | null => {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const file = raw as Record<string, unknown>
  const id = typeof file.id === 'string' ? file.id : ''
  if (!id) {
    return null
  }
  return {
    id,
    url: typeof file.url === 'string' ? file.url : undefined,
    archived: file.archived === false ? false : true,
    name: typeof file.name === 'string' ? file.name : undefined,
    mime: typeof file.mime === 'string' ? file.mime : undefined,
    size: number(file.size),
    isImage: typeof file.isImage === 'boolean' ? file.isImage : undefined,
  }
}

const normalizeItem = (raw: unknown): SyncExportItem | null => {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const item = raw as Record<string, unknown>
  const id = typeof item.id === 'string' ? item.id : ''
  if (!id) {
    return null
  }
  return {
    id,
    rev: number(item.rev, 1),
    updatedAt: number(item.updatedAt),
    deleted: item.deleted === true,
    payload: item.payload ?? item.session ?? null,
    files: Array.isArray(item.files)
      ? item.files.map(normalizeFile).filter((file): file is SyncExportFile => file !== null)
      : [],
  }
}

export const fetchExportPage = async (
  server: RelayServer,
  cursor = 0,
  limit = 50
): Promise<SyncExportPage> => {
  try {
    const response = await relayFetch(
      server,
      `/api/v1/sync/export?limit=${limit}&cursor=${encodeURIComponent(String(cursor))}`
    )
    // 老中继没有导出接口：交给调用方降级，不当作网络失败
    if (response.status === 404 || response.status === 501) {
      return { ok: false, unsupported: true, status: response.status }
    }
    if (!response.ok) {
      return { ok: false, status: response.status }
    }
    const body = (await response.json()) as {
      items?: unknown[]
      cursor?: unknown
      nextCursor?: unknown
      hasMore?: unknown
      total?: unknown
    }
    const items = Array.isArray(body.items)
      ? body.items.map(normalizeItem).filter((item): item is SyncExportItem => item !== null)
      : []
    const nextCursor = number(body.cursor, number(body.nextCursor, cursor))
    const hasMore = typeof body.hasMore === 'boolean' ? body.hasMore : items.length >= limit
    return {
      ok: true,
      items,
      cursor: nextCursor,
      hasMore,
      total: number(body.total, 0),
    }
  } catch {
    return { ok: false }
  }
}
