import appIcon from './assets/app-icon.png'
import bgVideo from './assets/bg-vup.mp4'
import { useEffect, useState } from 'react'
import { BookOpen, Copy, FileText, Flame, Image as ImageIcon, Library, Loader2, Minus, Pause, Settings, Square, UploadCloud, X } from 'lucide-react'
import { useApp, type View } from './store/useApp'
import { Modal, Toasts } from './components/ui'
import TaskBar from './components/TaskBar'
import ErrorBoundary from './components/ErrorBoundary'
import LibraryPage from './pages/LibraryPage'
import BookPage from './pages/BookPage'
import ChapterEditor from './pages/ChapterEditor'
import PublishPage from './pages/PublishPage'
import SettingsPage from './pages/SettingsPage'
import GenreHeatPage from './pages/GenreHeatPage'
import CoverWorkbenchPage from './pages/CoverWorkbenchPage'
import { writingPercent } from './lib/progress'
import { applyThemeToDom } from './lib/theme'

const NAV: { view: View; label: string; icon: typeof Library }[] = [
  { view: 'library', label: '书库', icon: Library },
  { view: 'book', label: '创作台', icon: BookOpen },
  { view: 'covers', label: '封面工作台', icon: ImageIcon },
  { view: 'genreHeat', label: '题材热度', icon: Flame },
  { view: 'publish', label: '发布中心', icon: UploadCloud },
  { view: 'settings', label: '设置', icon: Settings }
]

/**
 * 底部状态区：写作进度条和后台任务条并排放在这里。
 * 以前两者各自悬浮在底部同一个位置，同时出现时会叠在一起，还会盖住列表的最后几行。
 */
function StatusDock({ children }: { children: React.ReactNode }): React.ReactNode {
  const hasStatus = useApp((s) => !!s.status?.running)
  const hasTasks = useApp((s) => s.tasks.some((t) => t.status === 'running'))
  if (!hasStatus && !hasTasks) return null
  // 状态区是布局里真实的一行（不是悬浮层）：出现时把内容区顶上去，内容不会被盖住
  return <div className="flex shrink-0 items-end justify-center gap-3 p-4">{children}</div>
}

function ProgressBar(): React.ReactNode {
  const status = useApp((s) => s.status)
  const stream = useApp((s) => s.stream)
  const events = useApp((s) => s.events)
  const [logOpen, setLogOpen] = useState(false)

  // 进度按"写到哪了"算：已经写完的章数，加上正在写的这一章走到哪一步（见 writingPercent）。
  // 已写出的字数和单章目标字数由主进程随事件带来，界面不自己猜
  const pct = status ? writingPercent(status, status.streamedChars ?? 0, status.wordsPerChapter ?? 2200) : 0
  // 正文写完之后的处理步骤。这时没有新正文生成，"暂停"没有意义，旧的正文字迹也不该再显示
  const processing = !!status && ['ending', 'ending-failed', 'memory', 'review', 'review-failed', 'fix', 'fix-failed', 'deai', 'deai-failed'].includes(status.phase)
  const writingPhase = status?.running && !processing

  return (
    <>
      {status?.running && (
        <div data-progress-bar className="w-[min(760px,92%)] shrink-0 rounded-2xl border border-accent/20 bg-panel2/95 px-4 py-3 shadow-2xl backdrop-blur">
          <div className="flex items-center gap-3">
              <Loader2 size={15} className="animate-spin text-accent" />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="truncate text-[12.5px] text-fg/85">{status.message || status.phase}</span>
                  {/* 已完成几章，和总进度 */}
                  <span className="shrink-0 text-[11px] tabular-nums text-mist-400">
                    {status.done}/{status.total} · {pct}%
                  </span>
                </div>
                {/* 进度条始终显示真实进度：写正文时按已写出的字数走，处理步骤按走到第几步走 */}
                <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-fg/10">
                  <div className="h-full rounded-full accent-gradient transition-all duration-700" style={{ width: `${Math.max(2, pct)}%` }} />
                </div>
                {writingPhase && stream && (
                  <div className="mt-1.5 line-clamp-1 text-[11px] leading-relaxed text-fg/30">{stream.slice(-120)}</div>
                )}
              </div>
              <button
                className="rounded-lg p-1.5 text-mist-400 hover:bg-fg/10 hover:text-fg"
                title="查看日志"
                onClick={() => setLogOpen(true)}
              >
                <FileText size={13} />
              </button>
              {/* 处理步骤没有"写了一半的正文"可以保存，所以不提供暂停，只保留停止 */}
              {writingPhase && (
                <button
                  className="rounded-lg p-1.5 text-mist-400 hover:bg-fg/10 hover:text-fg"
                  title="暂停（已生成部分会存为草稿）"
                  onClick={() => void window.api.pipeline.pause()}
                >
                  <Pause size={14} />
                </button>
              )}
              <button
                className="rounded-lg p-1.5 text-mist-400 hover:bg-fg/10 hover:text-fg"
                title="停止"
                onClick={() => void window.api.pipeline.stop()}
              >
                <Square size={13} />
              </button>
            </div>
        </div>
      )}

      <Modal
        open={logOpen}
        title="写作日志"
        subtitle={`${events.length} 条记录 · 任务进行中可随时暂停或停止`}
        onClose={() => setLogOpen(false)}
        width="max-w-3xl"
      >
        <div className="space-y-0.5 font-mono text-[11px] leading-relaxed">
          {events.length === 0 ? (
            <p className="py-6 text-center text-fg/30">暂无日志</p>
          ) : (
            events.slice(-200).map((e, i) => (
              <div key={i} className="flex gap-2 border-b border-line/5 py-1 last:border-0">
                <span className="shrink-0 text-fg/25">
                  {e.at ? new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false }) : '--:--:--'}
                </span>
                <span
                  className={`w-20 shrink-0 ${
                    e.type === 'error'
                      ? 'text-danger'
                      : e.type === 'chapter_done'
                        ? 'text-ok'
                        : e.type === 'done'
                          ? 'text-accent'
                          : 'text-fg/35'
                  }`}
                >
                  {e.type}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all text-fg/60">{e.message}</span>
              </div>
            ))
          )}
        </div>
      </Modal>
    </>
  )
}

/**
 * 窗口最上面的标题栏：整条通栏、底色跟主题一致，底下有一条清楚的分界线，和下面的内容分开。
 * 左边是软件图标和名字，右边是自己画的最小化/最大化/关闭按钮（也跟主题色走）。
 * 整条可以拖动窗口，双击最大化。
 */
function TitleBar(): React.ReactNode {
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    void window.api.app.winIsMaximized().then(setMaximized)
    return window.api.app.onWinMaximized(setMaximized)
  }, [])
  const drag = { WebkitAppRegion: 'drag' } as React.CSSProperties
  const noDrag = { WebkitAppRegion: 'no-drag' } as React.CSSProperties
  return (
    <div
      className="relative z-10 flex h-9 shrink-0 items-stretch border-b border-line/20 bg-app/75 backdrop-blur-md"
      style={drag}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest('button')) return
        void window.api.app.winToggleMaximize()
      }}
    >
      <div className="flex items-center gap-2 pl-3">
        <img src={appIcon} alt="" className="h-4 w-4 rounded-[4px]" draggable={false} />
        <span className="text-[11.5px] font-medium tracking-wide text-fg/55">熊喵AI写作</span>
      </div>
      <div className="flex min-w-0 flex-1 items-stretch justify-end">
        <div className="flex h-full items-stretch" style={noDrag}>
          <button
            className="flex w-11 items-center justify-center text-fg/55 transition hover:bg-fg/8 hover:text-fg"
            title="最小化"
            onClick={() => void window.api.app.winMinimize()}
          >
            <Minus size={14} />
          </button>
          <button
            className="flex w-11 items-center justify-center text-fg/55 transition hover:bg-fg/8 hover:text-fg"
            title={maximized ? '还原' : '最大化'}
            onClick={() => void window.api.app.winToggleMaximize()}
          >
            {maximized ? <Copy size={12} /> : <Square size={11} />}
          </button>
          <button
            className="flex w-11 items-center justify-center text-fg/55 transition hover:bg-red-500 hover:text-white"
            title="关闭"
            onClick={() => void window.api.app.winClose()}
          >
            <X size={15} />
          </button>
        </div>
      </div>
    </div>
  )
}

export default function App(): React.ReactNode {
  const ready = useApp((s) => s.ready)
  const view = useApp((s) => s.view)
  const bookId = useApp((s) => s.bookId)
  const chapterId = useApp((s) => s.chapterId)
  const books = useApp((s) => s.books)
  const navigate = useApp((s) => s.navigate)
  const init = useApp((s) => s.init)
  const ui = useApp((s) => s.settings?.ui)

  useEffect(() => {
    void init()
  }, [init])

  // 主题与主题色：跟随设置实时生效
  useEffect(() => {
    applyThemeToDom(ui?.theme, ui?.accent)
  }, [ui?.theme, ui?.accent])

  const currentBook = books.find((b) => b.id === bookId)

  return (
    <div className="app-bg relative flex h-full w-full flex-col">
      {/* 背景视频：铺满整个窗口，循环静音播放。
          主内容区和侧栏各盖一层半透明毛玻璃（app-content / bg-sidebar/85），
          视频的颜色还透得出来，文字和列表也看得清（不会像直接压在视频上那样看不见） */}
      <video
        className="pointer-events-none absolute inset-0 z-0 h-full w-full object-cover"
        src={bgVideo}
        autoPlay
        loop
        muted
        playsInline
      />
      <TitleBar />
      <div className="relative z-10 flex min-h-0 flex-1">
      <aside className="flex w-[224px] shrink-0 flex-col border-r border-line/20 bg-sidebar/85 px-3 py-4 backdrop-blur-xl">
        <div className="brand-logo mb-7 flex items-center gap-2.5 px-2">
          <div className="h-9 w-9 shrink-0 overflow-hidden rounded-[10px] shadow-lg shadow-accent/25 ring-1 ring-line/12">
            <img src={appIcon} alt="熊喵AI写作" className="h-full w-full object-cover" draggable={false} />
          </div>
          <div className="font-serif-cn text-[15px] font-semibold tracking-wide text-fg">熊喵AI写作</div>
        </div>

        <nav className="flex flex-col gap-1">
          {NAV.map((item) => {
            const Icon = item.icon
            const active = view === item.view || (item.view === 'book' && view === 'editor')
            // 没选作品时点创作台：不再禁用（禁用会让用户以为点击没反应），
            // 而是给出明确提示，并把用户带回书库选书。
            const needsBook = item.view === 'book' && !bookId
            return (
              <button
                key={item.view}
                className={`nav-item ${active ? 'nav-item-active' : ''} ${needsBook ? 'opacity-45' : ''}`}
                title={needsBook ? '先在书库选择或新建一本作品' : undefined}
                onClick={() => {
                  if (needsBook) {
                    useApp.getState().toast('info', '先在书库选择或新建一本作品')
                    navigate('library')
                    return
                  }
                  navigate(item.view)
                }}
              >
                <Icon size={16} />
                <span className="flex-1 text-left">{item.label}</span>
                {item.view === 'book' && currentBook && (
                  <span className="max-w-[70px] truncate text-[10px] text-fg/30">{currentBook.title}</span>
                )}
              </button>
            )
          })}
        </nav>

        <div className="mt-auto space-y-2 px-2">
          <div className="hairline" />
          <div className="text-[10.5px] leading-relaxed text-fg/20">
            记忆引擎 · 分层上下文
            <br />
            长篇连贯性优先
          </div>
        </div>
      </aside>

      <main className="app-content relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="page-scroll min-h-0 flex-1 overflow-y-auto">
          <ErrorBoundary key={`${view}:${bookId ?? ''}:${chapterId ?? ''}`}>
          {!ready ? (
            <div className="flex h-full items-center justify-center gap-2 text-sm text-mist-400">
              <Loader2 size={16} className="animate-spin" /> 正在加载本地书库…
            </div>
          ) : view === 'library' ? (
            <LibraryPage />
          ) : view === 'book' ? (
            <BookPage />
          ) : view === 'editor' ? (
            <ChapterEditor />
          ) : view === 'publish' ? (
            <PublishPage />
          ) : view === 'genreHeat' ? (
            <GenreHeatPage />
          ) : view === 'covers' ? (
            <CoverWorkbenchPage />
          ) : (
            <SettingsPage />
          )}
          </ErrorBoundary>
        </div>
        {/* 写作进度和后台任务并排放在底部，不再叠在一起；它们占据自己的高度，不会盖住内容 */}
        <StatusDock>
          <ProgressBar />
          <TaskBar />
        </StatusDock>
      </main>
      </div>

      <Toasts />
    </div>
  )
}
