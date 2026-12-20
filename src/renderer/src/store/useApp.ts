import { create } from 'zustand'
import type { AppSettings, AppTask, Book, PipelineEvent, PipelineStatus } from '@shared/types'

export type View = 'library' | 'book' | 'editor' | 'publish' | 'settings' | 'genreHeat' | 'covers'

export interface ToastMsg {
  id: number
  type: 'info' | 'success' | 'error'
  message: string
}

interface AppStore {
  ready: boolean
  view: View
  bookId: string | null
  chapterId: string | null
  books: Book[]
  settings: AppSettings | null
  events: PipelineEvent[]
  status: PipelineStatus | null
  /** 后台任务（去AI味 / 审校 / 修稿 / 写记忆 / 封面 / 标签 / 发布…） */
  tasks: AppTask[]
  stream: string
  streamChapter: number | null
  dataVersion: number
  toasts: ToastMsg[]
  /** 从题材热度页点了"写这个"：书库要打开新建书窗口，并填好这个题材和受众。seq 每次点都不同 */
  newBookRequest: { genre: string; audience: string; seq: number } | null
  init: () => Promise<void>
  navigate: (view: View, payload?: { bookId?: string | null; chapterId?: string | null; newBookGenre?: string; newBookAudience?: 'male' | 'female' }) => void
  refreshBooks: () => Promise<void>
  pushEvent: (e: PipelineEvent) => void
  toast: (type: ToastMsg['type'], message: string) => void
  dismiss: (id: number) => void
  setSettings: (s: AppSettings) => void
}

let toastSeq = 1
/** "写这个"请求的编号，每点一次加一 */
let newBookSeq = 0

/**
 * 把提示文字变成用户看得懂的说法：
 * - 去掉软件内部自动加上的英文技术信息（如 "Error invoking remote method 'books:concept': Error:"）
 * - 还没配置模型时，直接说要去做什么，并打开设置页
 */
export function plainMessage(message: string): string {
  let text = String(message || '')
  // Electron 在调用失败时加上的英文前缀，可能重复出现
  for (let i = 0; i < 3 && /Error invoking remote method '[^']*':\s*(Error:\s*)?/.test(text); i++) {
    text = text.replace(/Error invoking remote method '[^']*':\s*(Error:\s*)?/, '')
  }
  text = text.trim()
  if (/未配置 API/.test(text)) {
    return '还没有配置 AI 模型，这一步做不了。已为你打开设置页：在「模型接入」里添加一个服务商并填好密钥，然后回来再试。'
  }
  return text
}

export const useApp = create<AppStore>((set, get) => ({
  ready: false,
  view: 'library',
  bookId: null,
  chapterId: null,
  books: [],
  settings: null,
  events: [],
  status: null,
  tasks: [],
  stream: '',
  streamChapter: null,
  dataVersion: 0,
  toasts: [],
  newBookRequest: null,

  init: async () => {
    try {
      const [settings, books, status] = await Promise.all([
        window.api.settings.get(),
        window.api.books.list(),
        window.api.pipeline.status()
      ])
      set({ settings, books, status, ready: true })
    } catch (err) {
      get().toast('error', `初始化失败：${(err as Error).message}`)
      set({ ready: true })
    }

    window.api.pipeline.onEvent((e) => get().pushEvent(e))

    // 后台任务：主进程是唯一事实来源，切页/重进都不丢状态
    const applyTask = (task: AppTask): void => {
      const list = get().tasks
      const idx = list.findIndex((x) => x.id === task.id)
      const next = idx >= 0 ? list.map((x, i) => (i === idx ? task : x)) : [task, ...list]
      set({ tasks: next.slice(0, 60) })
      if (task.status === 'done') {
        const msg = task.kind === 'deai' ? task.message : `${task.title}：${task.message}`
        get().toast('success', msg)
        set({ dataVersion: get().dataVersion + 1 })
      }
      if (task.status === 'error') get().toast('error', `${task.title}：${task.error || task.message}`)
    }
    window.api.tasks.onEvent(applyTask)
    void window.api.tasks.list().then((list) => set({ tasks: list }))

    // 索引被自动重建时告知用户（换了向量模型等情况）
    window.api.memory.onAutoRebuilt((list) => {
      if (!list.length) return
      const names = list.slice(0, 2).map((x) => x.title).join('、')
      const more = list.length > 2 ? ` 等 ${list.length} 本` : ''
      get().toast('info', `记忆索引已自动重建：${names}${more}`)
      set({ dataVersion: get().dataVersion + 1 })
    })
    setInterval(() => {
      void window.api.pipeline.status().then((s) => set({ status: s }))
    }, 2500)
  },

  navigate: (view, payload) =>
    set((s) => ({
      view,
      bookId: payload && 'bookId' in payload ? (payload.bookId ?? s.bookId) : s.bookId,
      chapterId: payload && 'chapterId' in payload ? (payload.chapterId ?? null) : view === 'editor' ? s.chapterId : null,
      // 从题材热度页点"写这个"回来：书库直接打开新建书窗口，题材和受众已经填好。
      // seq 是递增的编号：同一个题材连点两次，书库也能知道这是新的一次
      newBookRequest: payload?.newBookGenre
        ? { genre: payload.newBookGenre, audience: payload.newBookAudience === 'female' ? '女频' : '男频', seq: ++newBookSeq }
        : s.newBookRequest
    })),

  refreshBooks: async () => {
    const books = await window.api.books.list()
    set({ books, dataVersion: get().dataVersion + 1 })
  },

  pushEvent: (e) => {
    const s = get()
    // 事件里带着"写到哪了"：已完成几章、正在写第几章、这一章已写出的字数。
    // 进度条按这些数字算，所以每收到一个事件就同步过去，界面上的进度和真实进度才对得上
    const syncProgress = (status: typeof s.status): typeof s.status => {
      const p = e.progress
      if (!status?.running || !p) return status
      return {
        ...status,
        current: p.current ?? status.current,
        total: p.total ?? status.total,
        done: p.done ?? status.done,
        streamedChars: p.streamedChars ?? status.streamedChars ?? 0,
        wordsPerChapter: p.wordsPerChapter ?? status.wordsPerChapter
      }
    }
    if (e.type === 'log' && e.phase === 'streaming') {
      set({ stream: e.message, streamChapter: e.chapterNo ?? null, status: syncProgress(s.status) })
      return
    }
    const events = [...s.events, e].slice(-300)
    // 进度条显示的是 status 里的阶段和文字。主进程只转发事件，不会单独推送状态，
    // 所以每收到一个事件就把阶段同步过去，否则进度条会一直停在写作刚开始时的样子
    let status = s.status?.running && (e.phase || e.message) ? { ...s.status, phase: e.phase || s.status.phase, message: e.message || s.status.message } : s.status
    status = syncProgress(status)
    if (e.type === 'chapter_done' || e.type === 'done' || e.type === 'error') {
      set({ events, stream: '', dataVersion: s.dataVersion + 1, status })
      if (e.type === 'chapter_done') void get().refreshBooks()
      if (e.type === 'done') {
        get().toast('success', e.message)
        void get().refreshBooks()
      }
      if (e.type === 'error') get().toast('error', e.message)
    } else {
      set({ events, status })
    }
  },

  toast: (type, message) => {
    const id = toastSeq++
    set((s) => ({ toasts: [...s.toasts, { id, type, message: plainMessage(message) }] }))
    // 软件还没配置模型时，错误的原因总是这一件事。只说"未配置"新用户不知道该做什么，
    // 所以直接把设置页打开，让人一进来就能看到该填的地方
    if (type === 'error' && /未配置 API/.test(message)) get().navigate('settings')
    setTimeout(() => get().dismiss(id), type === 'error' ? /未配置 API/.test(message) ? 12000 : 6000 : 3200)
  },

  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  setSettings: (settings) => set({ settings })
}))
