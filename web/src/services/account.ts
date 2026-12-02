import { create } from 'zustand'

/** Platform 钱包：currency 为 CNY / USD，balance 为十进制字符串 */
export type AccountWallet = { currency: string; balance: string }

export type AccountStatus = 'signed-out' | 'authorizing' | 'signed-in' | 'error'

export type AccountState = {
  /** Harness 账号令牌：account 通道用它代替 API Key 调官方接口 */
  token: string
  status: AccountStatus
  name: string
  avatar: string
  email: string
  balance: AccountWallet[]
  bonus: AccountWallet[]
  message: string
  /** 是否正在刷新资料/余额 */
  refreshing: boolean
}

type NativeAccountPayload = Partial<AccountState> & { status?: AccountStatus }

type NativeAuthBridge = {
  cached: () => string
  token?: () => string
  signIn: () => void
  refresh: () => void
  signOut: () => void
}

const initial: AccountState = {
  token: '',
  status: 'signed-out',
  name: '',
  avatar: '',
  email: '',
  balance: [],
  bonus: [],
  message: '',
  refreshing: false,
}

export const useAccount = create<AccountState>(() => ({ ...initial }))

const ACCOUNT_KEY = 'deeplink-web:account'

type WebAccount = {
  token: string
  name: string
  avatar: string
  email: string
  balance: AccountWallet[]
  bonus: AccountWallet[]
}

const readWebAccount = (): WebAccount | null => {
  try {
    const raw = localStorage.getItem(ACCOUNT_KEY)
    if (!raw) {
      return null
    }
    const parsed = JSON.parse(raw) as WebAccount
    return parsed.token ? parsed : null
  } catch {
    return null
  }
}

const writeWebAccount = (value: WebAccount | null) => {
  try {
    if (value) {
      localStorage.setItem(ACCOUNT_KEY, JSON.stringify(value))
    } else {
      localStorage.removeItem(ACCOUNT_KEY)
    }
  } catch {
    /* 隐私模式下写不进去，只在内存里生效 */
  }
}

/** 浏览器里的账号桥：OAuth 由本地服务完成，前端只负责弹窗与保存结果 */
const webBridge: NativeAuthBridge = {
  cached: () => {
    const account = readWebAccount()
    if (!account) {
      return JSON.stringify({ status: 'signed-out' })
    }
    return JSON.stringify({
      status: 'signed-in',
      name: account.name,
      avatar: account.avatar,
      email: account.email,
      balance: account.balance,
      bonus: account.bonus,
    })
  },
  token: () => readWebAccount()?.token ?? '',
  signIn: () => {
    const sid = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
      n.toString(16).padStart(2, '0')
    ).join('')
    // 与安卓端一致：设备 ID 本机持久化，换码时一起提交
    const deviceKey = 'deeplink-web:device-id'
    let deviceId = localStorage.getItem(deviceKey) ?? ''
    if (!deviceId) {
      deviceId =
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
              n.toString(16).padStart(2, '0')
            ).join('')
      localStorage.setItem(deviceKey, deviceId)
    }
    const popup = window.open(
      `/webauth/start?sid=${encodeURIComponent(sid)}&device_id=${encodeURIComponent(deviceId)}`,
      `dsh-auth-${sid}`,
      'width=520,height=680,menubar=no,toolbar=no'
    )
    if (!popup || popup.closed) {
      emit({ status: 'error', message: '登录窗口被拦截，请允许弹出窗口后重试' })
      return
    }
    type AuthResult = {
      ok?: boolean
      message?: string
      account?: WebAccount
      /** 平台令牌在顶层返回，account 内不一定带 token */
      token?: string
      status?: string
    }
    let done = false
    let poll = 0
    const cleanup = () => {
      window.clearInterval(poll)
      window.removeEventListener('message', onMessage)
    }
    const finish = (payload: AuthResult) => {
      if (done) {
        return
      }
      done = true
      cleanup()
      if (!payload.ok) {
        emit({ status: 'error', message: payload.message ?? '登录失败，请重试' })
        return
      }
      // 令牌可能只在顶层 payload.token（服务端 loadAccount 的 account 不含 token）
      const token = payload.account?.token || payload.token
      if (!token) {
        emit({ status: 'error', message: '登录失败：未收到令牌' })
        return
      }
      const account: WebAccount = {
        token,
        name: payload.account?.name ?? '',
        avatar: payload.account?.avatar ?? '',
        email: payload.account?.email ?? '',
        balance: payload.account?.balance ?? [],
        bonus: payload.account?.bonus ?? [],
      }
      writeWebAccount(account)
      emit({ status: 'signed-in', ...account })
    }
    // 服务端按 sid 保存结果：即使跨源 postMessage 丢失，或回跳页太快关闭，也能拿到结果
    const checkResult = async (): Promise<boolean> => {
      try {
        const response = await fetch(`/webauth/result?sid=${encodeURIComponent(sid)}`, {
          cache: 'no-store',
        })
        const payload = (await response.json()) as AuthResult & { status?: string }
        if (payload.status === 'pending') {
          return false
        }
        finish(payload)
        return true
      } catch {
        return false
      }
    }
    const onMessage = (event: MessageEvent) => {
      // 回跳可能落在 127.0.0.1 而页面开在 localhost，源不一致；用 opener 身份校验即可
      if (event.source !== popup) {
        return
      }
      const payload = event.data as AuthResult & { type?: string }
      if (payload?.type !== 'dsh-auth-result') {
        return
      }
      finish(payload)
    }
    window.addEventListener('message', onMessage)
    let closedAt = 0
    poll = window.setInterval(() => {
      void checkResult().then((got) => {
        if (done || got) {
          return
        }
        // 平台换码可能比弹窗关闭慢：关闭后再给 15 秒宽限期继续取结果
        if (popup.closed) {
          if (!closedAt) {
            closedAt = Date.now()
          }
          if (Date.now() - closedAt > 15_000) {
            finish({ ok: false, message: '已取消登录，或授权结果未同步，请重试' })
          }
        }
      })
    }, 800)
  },
  refresh: () => {
    const token = readWebAccount()?.token
    if (!token) {
      emit({ status: 'signed-out' })
      return
    }
    fetch('/webauth/profile', { headers: { 'x-dsh-auth-token': token } })
      .then(async (response) => {
        const payload = (await response.json()) as NativeAccountPayload
        if (!response.ok) {
          throw new Error(payload.message ?? '刷新失败')
        }
        const account = readWebAccount()
        if (account) {
          writeWebAccount({ ...account, ...payload } as WebAccount)
        }
        emit({ ...payload, status: 'signed-in' })
      })
      .catch((error: unknown) => {
        emit({
          status: 'error',
          message: error instanceof Error ? error.message : '刷新失败',
        })
      })
  },
  signOut: () => writeWebAccount(null),
}

const bridge = (): NativeAuthBridge | undefined =>
  (window as unknown as { AndroidAuth?: NativeAuthBridge }).AndroidAuth ?? webBridge

/** 是否具备账号能力（原生壳或本地 Web 服务） */
export const hasNativeAccount = () => bridge() !== undefined

const emit = (payload: NativeAccountPayload) => apply(parse(payload))

const parse = (raw: unknown): NativeAccountPayload => {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as NativeAccountPayload
    } catch {
      return {}
    }
  }
  return (raw ?? {}) as NativeAccountPayload
}

const wallets = (value: unknown): AccountWallet[] =>
  Array.isArray(value)
    ? value.filter(
        (item): item is AccountWallet =>
          typeof item === 'object' && item !== null && 'balance' in item
      )
    : []

const apply = (payload: NativeAccountPayload) => {
  clearTimeout(pendingTimer)
  const status = payload.status as string | undefined
  if (status === 'authorize') {
    // 原生自己会打开系统浏览器，这里只更新提示状态
    useAccount.setState({ status: 'authorizing', message: '' })
    return
  }
  if (status === 'error') {
    useAccount.setState({
      status: 'error',
      refreshing: false,
      message: payload.message || '登录失败',
    })
    return
  }
  if (status === 'signed-out') {
    useAccount.setState({ ...initial })
    return
  }
  if (status === 'signed-in') {
    clearTimeout(refreshTimer)
    let token = ''
    try {
      token = bridge()?.token?.() ?? ''
    } catch {
      token = ''
    }
    useAccount.setState({
      token,
      status: 'signed-in',
      name: payload.name ?? '',
      avatar: payload.avatar ?? '',
      email: payload.email ?? '',
      balance: wallets(payload.balance),
      bonus: wallets(payload.bonus),
      message: '',
      refreshing: false,
    })
    return
  }
  if (status === 'authorizing') {
    useAccount.setState({ status: 'authorizing', message: '' })
  }
}

/** 挂上原生回调并读取已缓存的账号，App 启动时调用一次 */
let accountListenersReady = false

export const setupAccount = () => {
  ;(window as unknown as { __dshAuth?: (payload: unknown) => void }).__dshAuth = (payload) =>
    apply(parse(payload))
  const native = bridge()
  if (!native) {
    return
  }
  try {
    apply(parse(native.cached()))
  } catch {
    /* 读取缓存失败时保持未登录状态 */
  }
  if (accountListenersReady) {
    return
  }
  accountListenersReady = true
  // 回调窗口关闭后用户切回主页面时，若本地已有令牌但界面没同步，再补一次
  const recoverFromCache = () => {
    const state = useAccount.getState()
    if (state.status === 'signed-in' || state.status === 'authorizing') {
      return
    }
    try {
      const cached = parse(native.cached())
      if (cached.status === 'signed-in' && bridge()?.token?.()) {
        apply(cached)
      }
    } catch {
      /* 读取缓存失败时保持当前状态 */
    }
  }
  window.addEventListener('focus', recoverFromCache)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      recoverFromCache()
    }
  })
}

let pendingTimer: ReturnType<typeof setTimeout> | undefined

export const signInAccount = () => {
  const native = bridge()
  if (!native) {
    return
  }
  useAccount.setState({ status: 'authorizing', message: '', refreshing: true })
  native.signIn()
  // 浏览器里没完成授权 / 找不到浏览器时，别让界面一直卡在「等待授权」
  clearTimeout(pendingTimer)
  pendingTimer = setTimeout(() => {
    if (useAccount.getState().status === 'authorizing') {
      useAccount.setState({
        status: 'error',
        refreshing: false,
        message: '未完成登录，请重试',
      })
    }
  }, 180_000)
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined

export const refreshAccount = (quiet = false) => {
  const native = bridge()
  if (!native) {
    return
  }
  // 轮询时不显示「刷新中」，避免设置页每次轮询都闪一下
  if (!quiet) {
    useAccount.setState({ refreshing: true })
  }
  native.refresh()
  // 原生迟迟不回调时结束「刷新中」，避免界面一直停在加载态
  clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    if (useAccount.getState().refreshing) {
      useAccount.setState({ refreshing: false })
    }
  }, 10_000)
}

export const signOutAccount = () => {
  bridge()?.signOut()
  useAccount.setState({ ...initial })
}

/** 取主要币种的余额，用于侧边栏展示 */
export const primaryBalance = (wallets: AccountWallet[]): string => {
  const wallet = wallets[0]
  if (!wallet) {
    return ''
  }
  const symbol = wallet.currency === 'USD' ? '$' : '¥'
  const value = Number(wallet.balance)
  const text = Number.isFinite(value) ? value.toFixed(2) : wallet.balance
  return `${symbol}${text}`
}

/** 同一币种多条钱包相加后展示 */
export const totalBalance = (wallets: AccountWallet[]): string => {
  if (wallets.length === 0) {
    return ''
  }
  const currency = wallets[0].currency
  const sum = wallets
    .filter((wallet) => wallet.currency === currency)
    .reduce((acc, wallet) => acc + (Number(wallet.balance) || 0), 0)
  const symbol = currency === 'USD' ? '$' : '¥'
  return `${symbol}${sum.toFixed(2)}`
}
