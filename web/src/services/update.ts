export const GITHUB_OWNER = 'xdtbp'
export const GITHUB_REPO = 'deeplink-web'
export const GITHUB_HOME = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}`

/** Gitee 镜像仓库：国内直连可达，作为默认入口 */
export const GITEE_OWNER = 'xdtbp'
export const GITEE_REPO = 'deeplink-web'
export const GITEE_HOME = `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}`

/** 网页版自己的仓库：更新检查只看这里的 Release */
export const WEB_OWNER = 'xdtbp'
export const WEB_REPO = 'deeplink-web'
export const WEB_HOME = `https://github.com/${WEB_OWNER}/${WEB_REPO}`

const SKIP_KEY = 'chat-demo:skip-version'

/**
 * 当前版本号：构建时由 rspack 从仓库根目录 version.json 注入到
 * <meta name="application-version">，运行时直接读，避免前后端各写一份。
 */
export const getAppVersion = (): string => {
  try {
    const meta = document
      .querySelector('meta[name="application-version"]')
      ?.getAttribute('content')
      ?.trim()
    if (meta) {
      return meta
    }
  } catch {
    /* 非浏览器环境回退 */
  }
  return '1.0.0'
}

/** 语义化版本比较：a > b 返回正数，a < b 返回负数，相等返回 0 */
export const compareVersion = (a: string, b: string): number => {
  const core = (value: string) => value.trim().replace(/^v/i, '').split(/[+-]/)[0]
  const left = core(a).split('.').map((part) => Number.parseInt(part, 10) || 0)
  const right = core(b).split('.').map((part) => Number.parseInt(part, 10) || 0)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) {
      return diff
    }
  }
  const pre = (value: string) => /-(alpha|beta|rc|pre|dev)/i.test(value.trim())
  const preA = pre(a)
  const preB = pre(b)
  if (preA === preB) {
    return 0
  }
  return preA ? -1 : 1
}

export type UpdateSource = 'gitee' | 'github'

export type UpdateLink = {
  source: UpdateSource
  url: string
}

export type UpdateInfo = {
  /** 线上版本不高于本地（无需更新） */
  upToDate: boolean
  /** 本地版本 */
  current: string
  /** 线上最新版本 */
  version: string
  /** 首选下载页 */
  url: string
  /** 可用的下载页；网页版只有 GitHub */
  links: UpdateLink[]
  /** 版本号来自哪个源；用于排障日志 */
  source: UpdateSource
}

type ServerUpdate = {
  current?: unknown
  latest?: unknown
  hasUpdate?: unknown
  url?: unknown
  error?: unknown
}

/**
 * 问同源服务端：它持有可选的 GITHUB_TOKEN，能查私有仓库，也避免浏览器被限流。
 * 静态托管（没有 server.mjs）时返回 null，由调用方回退到 GitHub 直连。
 */
const checkViaServer = async (): Promise<UpdateInfo | null> => {
  try {
    const response = await fetch('/api/v1/app/update', {
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) {
      return null
    }
    const data = (await response.json()) as ServerUpdate
    const version = typeof data.latest === 'string' ? data.latest.trim() : ''
    if (!version) {
      return null
    }
    const url =
      typeof data.url === 'string' && data.url ? data.url : `${WEB_HOME}/releases`
    // 以页面实际加载的版本为准重新判断，避免服务端版本与静态产物不一致时误报
    return {
      upToDate: compareVersion(version, getAppVersion()) <= 0,
      current: getAppVersion(),
      version,
      url,
      links: [{ source: 'github', url }],
      source: 'github',
    }
  } catch {
    return null
  }
}

/** 没有服务端时直连 GitHub；私有仓库会 404，属预期 */
const checkViaGithub = async (): Promise<UpdateInfo> => {
  const response = await fetch(
    `https://api.github.com/repos/${WEB_OWNER}/${WEB_REPO}/releases/latest`,
    { headers: { Accept: 'application/vnd.github+json' } }
  )
  if (!response.ok) {
    throw new Error(String(response.status))
  }
  const data = (await response.json()) as { tag_name?: unknown; html_url?: unknown }
  const tag = typeof data.tag_name === 'string' ? data.tag_name : ''
  const version = tag.replace(/^v/i, '').trim()
  if (!version) {
    throw new Error('no-version')
  }
  const url =
    typeof data.html_url === 'string' && data.html_url ? data.html_url : `${WEB_HOME}/releases`
  return {
    upToDate: compareVersion(version, getAppVersion()) <= 0,
    current: getAppVersion(),
    version,
    url,
    links: [{ source: 'github', url }],
    source: 'github',
  }
}

/** 检查 xdtbp/deeplink-web 的最新 Release；同源接口不可用时回退 GitHub 直连 */
export const checkUpdate = async (): Promise<UpdateInfo> => {
  const viaServer = await checkViaServer()
  if (viaServer) {
    return viaServer
  }
  return checkViaGithub()
}

/** 用户选择「跳过此版本」后记住，等更高版本出现时再提示 */
export const skippedVersion = (): string => {
  try {
    return localStorage.getItem(SKIP_KEY) ?? ''
  } catch {
    return ''
  }
}

export const skipVersion = (version: string) => {
  try {
    localStorage.setItem(SKIP_KEY, version)
  } catch {
    /* 存储不可用时本次会话内不再提示 */
  }
}
