import { create } from 'zustand'

/** 整库拉取的阶段：正文 → 扫描附件 → 下载附件 */
export type PullAllPhase = '' | 'sessions' | 'files' | 'done'

type PullAllState = {
  running: boolean
  phase: PullAllPhase
  /** 已处理的会话数 */
  sessions: number
  /** 已下载的附件数 */
  files: number
  /** 本阶段计划下载的附件数（可能分页累加） */
  totalFiles: number
  /** 服务端给出的会话总数，未知时为 0 */
  totalSessions: number
  via: '' | 'export' | 'legacy'
  error: string
  start: () => void
  patch: (patch: Partial<PullAllState>) => void
  finish: (result: { sessions: number; files: number; via: 'export' | 'legacy' }) => void
  fail: (message: string) => void
  reset: () => void
}

export const usePullAll = create<PullAllState>((set) => ({
  running: false,
  phase: '',
  sessions: 0,
  files: 0,
  totalFiles: 0,
  totalSessions: 0,
  via: '',
  error: '',
  start: () =>
    set({
      running: true,
      phase: 'sessions',
      sessions: 0,
      files: 0,
      totalFiles: 0,
      totalSessions: 0,
      via: '',
      error: '',
    }),
  patch: (patch) => set(patch),
  finish: ({ sessions, files, via }) =>
    set({ running: false, phase: 'done', sessions, files, via, error: '' }),
  fail: (message) => set({ running: false, phase: '', error: message }),
  reset: () =>
    set({
      running: false,
      phase: '',
      sessions: 0,
      files: 0,
      totalFiles: 0,
      totalSessions: 0,
      via: '',
      error: '',
    }),
}))
