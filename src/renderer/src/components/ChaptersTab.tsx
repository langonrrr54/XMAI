import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BookOpen, Copy, FileText, ListPlus, Loader2, PenLine, RefreshCw, ShieldCheck, Sparkles, Wand2 } from 'lucide-react'
import type { Book, Chapter, OutlineNode, ReviewIssue } from '@shared/types'
import { useApp } from '../store/useApp'
import { EmptyState, Modal, StatusDot } from './ui'
import DeAiBatchPanel from './DeAiBatchPanel'
import { ReadAloudPanel, ReadAloudText, loadNarratorSettings, useReadAloud } from './ReadAloud'
import { cnStatus, fmtTime } from '../lib/format'

export default function ChaptersTab({ book, onChanged }: { book: Book; onChanged: () => void }): React.ReactNode {
  const navigate = useApp((s) => s.navigate)
  const toast = useApp((s) => s.toast)
  const dataVersion = useApp((s) => s.dataVersion)

  const [chapters, setChapters] = useState<Chapter[]>([])
  const [outlines, setOutlines] = useState<OutlineNode[]>([])
  /** 审校记下的备注：哪一章审出了什么问题。章节列表上要能看到，不能只存在记忆里 */
  const [notes, setNotes] = useState<{ id: string; chapterNo: number; content: string; createdAt: number }[]>([])
  /** 还没解决的审校问题：之后的审校会先复核它们，没解决的不会消失 */
  const [openIssues, setOpenIssues] = useState<ReviewIssue[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  // 主进程里本书有写作任务时（含跨页、含重写），这些按钮保持忙碌态而不是回到可点击
  const pipelineStatus = useApp((s) => s.status)
  const runningHere = !!pipelineStatus?.running && pipelineStatus.bookId === book.id
  const locked = !!busy || runningHere
  const [reader, setReader] = useState<Chapter | null>(null)
  const [readerBusy, setReaderBusy] = useState(false)
  /** 「跳到第几章」输入框里的内容 */
  const [jumpTo, setJumpTo] = useState('')
  const listRef = useRef<HTMLDivElement | null>(null)
  /** 章节多到需要翻很久时，才显示"跳到第几章"」 */
  const needsJump = chapters.length > 60
  /**
   * 章节按组折叠：每 GROUP_SIZE 章一组，默认只展开最新的一组。
   * 实测用户写到 400 章时，全部列出来要翻很久才找到某一章
   */
  const GROUP_SIZE = 20
  /** 展开的组（按起始章号记）；null 表示还没初始化 */
  const [openGroups, setOpenGroups] = useState<Set<number> | null>(null)
  /** 只看待审校的章节 */
  const [onlyReview, setOnlyReview] = useState(false)
  /** 按标题搜索 */
  const [search, setSearch] = useState('')

  const groupStart = (chapterNo: number): number => Math.floor((chapterNo - 1) / GROUP_SIZE) * GROUP_SIZE + 1
  const needsFolding = chapters.length > GROUP_SIZE * 2
  const latestStart = chapters.length ? groupStart(chapters[chapters.length - 1].chapterNo) : 0
  // 第一次渲染时展开最新的一组；之后新写出的章节落到新的一组时，跟着展开
  const expanded = useMemo(() => {
    if (openGroups) return openGroups
    return new Set<number>([latestStart])
  }, [openGroups, latestStart])
  useEffect(() => {
    if (openGroups && !openGroups.has(latestStart) && chapters.some((c) => groupStart(c.chapterNo) === latestStart)) {
      // 新的一组里有了章节：自动展开它，旧的组保持用户原来的选择
      setOpenGroups(new Set<number>([...openGroups, latestStart]))
    }
  }, [latestStart])

  /** 把某一组展开（跳转、筛选时用） */
  const revealGroup = (chapterNo: number): void => {
    const start = groupStart(chapterNo)
    if (expanded.has(start)) return
    setOpenGroups(new Set<number>([...expanded, start]))
  }

  /** 滚动到指定的章号，并把那一章闪一下，方便在长列表里认出来 */
  const jumpToChapter = (chapterNo: number): void => {
    const target = chapters.find((c) => c.chapterNo === chapterNo)
    if (!target) {
      toast('info', `没有第 ${chapterNo} 章（这本书目前到第 ${chapters[chapters.length - 1]?.chapterNo || 0} 章）`)
      return
    }
    const row = listRef.current?.querySelector<HTMLElement>(`[data-chapter-no="${chapterNo}"]`)
    if (!row) return
    // 滚到屏幕中间偏上的位置
    row.scrollIntoView({ block: 'center' })
    row.classList.add('ring-2', 'ring-accent/60')
    window.setTimeout(() => row.classList.remove('ring-2', 'ring-accent/60'), 1600)
  }


  const load = useCallback(async () => {
    const [cs, os, ns, issues] = await Promise.all([
      window.api.chapters.list(book.id),
      window.api.outline.list(book.id),
      window.api.memory.reviewNotes(book.id),
      window.api.memory.openIssues(book.id)
    ])
    setChapters(cs)
    setOutlines(os.filter((o) => o.level === 'chapter'))
    setNotes(ns)
    setOpenIssues(issues)
    setLoading(false)
  }, [book.id])

  const openReader = async (id: string): Promise<void> => {
    setReaderBusy(true)
    try {
      const full = await window.api.chapters.get(id)
      if (full) setReader(full)
    } catch (err) {
      toast('error', `读取失败：${(err as Error).message}`)
    } finally {
      setReaderBusy(false)
    }
  }

  useEffect(() => {
    void load()
  }, [load, dataVersion])

  // 已完成章号（跳过流式中断留下的草稿），用于续写与细纲起点
  const lastNo = chapters.reduce((m, c) => (c.status !== 'planned' ? Math.max(m, c.chapterNo) : m), 0)
  // 每一章还没解决的审校问题数
  const openCountByChapter = useMemo(() => {
    const map = new Map<number, number>()
    for (const i of openIssues) map.set(i.chapterNo, (map.get(i.chapterNo) || 0) + 1)
    return map
  }, [openIssues])
  // 每一章最近的一条审校备注（备注新的在前，所以第一次出现的就是最近的）
  const noteByChapter = useMemo(() => {
    const map = new Map<number, { content: string; createdAt: number }>()
    for (const n of notes) if (n.chapterNo > 0 && !map.has(n.chapterNo)) map.set(n.chapterNo, n)
    return map
  }, [notes])
  const lastAnyNo = chapters.length ? chapters[chapters.length - 1].chapterNo : 0
  const pending = useMemo(() => outlines.filter((o) => o.seq > lastAnyNo).sort((a, b) => a.seq - b.seq), [outlines, lastAnyNo])
  // 按章号从小到大排好，再按组切分
  const sorted = useMemo(() => [...chapters].sort((a, b) => a.chapterNo - b.chapterNo), [chapters])
  const keyword = search.trim()
  const matches = (c: Chapter): boolean => {
    if (onlyReview && !((c.status !== 'planned' && c.wordCount > 0 && !(c.reviewDoneAt || 0)) || openCountByChapter.has(c.chapterNo))) return false
    if (keyword && !`${c.chapterNo} ${c.title}`.includes(keyword)) return false
    return true
  }
  const groups = useMemo(() => {
    const map = new Map<number, Chapter[]>()
    for (const c of sorted) {
      const start = groupStart(c.chapterNo)
      const list = map.get(start) || []
      list.push(c)
      map.set(start, list)
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0])
  }, [sorted])
  // 搜索或筛选时，所有组都展开，免得命中的一章藏在收起的组里
  const filtering = onlyReview || keyword.length > 0

  const genOutlines = async (): Promise<void> => {
    setBusy('outline')
    try {
      const list = await window.api.chapters.generateOutlines(book.id, lastNo + 1, 20)
      toast('success', `已生成 ${list.length} 章细纲`)
      await load()
    } catch (err) {
      toast('error', `细纲生成失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  /** 把审校失败过的、或正文改过之后还没重审的章节再审一遍 */
  const reviewPending = async (): Promise<void> => {
    setBusy('review')
    try {
      const res = await window.api.chapters.reviewPending(book.id)
      if (res.failed) {
        // 有问题的章节会先自动修稿；修不好的保持"待审校"，提示里说清楚是哪种情况
        toast('info', `已审校 ${res.reviewed} 章${res.fixed ? `，自动修稿 ${res.fixed} 章` : ''}，${res.failed} 章仍有问题，已保持待审校，可以打开这些章节手动修改`)
      } else toast('success', `已审校 ${res.reviewed} 章${res.fixed ? `，并自动修好了 ${res.fixed} 章` : ''}`)
      await load()
    } catch (err) {
      toast('error', `补审失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  const write = async (chapterNo?: number): Promise<void> => {
    setBusy(chapterNo ? `w${chapterNo}` : 'write')
    try {
      const res = await window.api.chapters.write(book.id, chapterNo)
      toast('success', `第 ${res.chapter.chapterNo} 章完成，${res.chapter.wordCount} 字`)
      await load()
      onChanged()
      navigate('editor', { bookId: book.id, chapterId: res.chapter.id })
    } catch (err) {
      toast('error', `生成失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  const [aloudCollapsed, setAloudCollapsed] = useState(false)
  /** 自动连读打开时，下一章在阅读窗口里打开后要立刻开始朗读 */
  const [autoStartNext, setAutoStartNext] = useState(false)
  // 阅读弹窗里的朗读控制器：关掉弹窗或换一章时自动停止朗读。
  // 必须放在下面的提前返回之前，否则加载前后调用的钩子数量不一致，界面会崩溃
  const readAloud = useReadAloud({
    text: reader?.content || '',
    chapterKey: reader?.id || '',
    enabled: !!reader,
    onError: (message) => toast('info', message),
    // 自动连读：读完这一章后切到下一章，下一章打开后自动从头读
    onChapterEnded: () => {
      if (!reader) return false
      // 勾选了"自动连读"才接着往下读
      if (!loadNarratorSettings().autoNext) return false
      // 章节列表不带正文（几百章时没必要都加载），所以这里只按章号挑候选，
      // 打开后发现那一章还没有正文，就接着往后找
      const upcoming = chapters.filter((c) => c.chapterNo > reader.chapterNo).sort((a, b) => a.chapterNo - b.chapterNo)
      if (!upcoming.length) {
        toast('info', '这已经是最后一章了，连读已停止')
        return false
      }
      // 这里不能直接改 reader（会打断当前章节的收尾），放到下一帧再切章
      window.setTimeout(() => void openNextWritten(upcoming.map((c) => c.id)), 0)
      return true
    }
  })

  /** 自动连读用：依次打开候选章节，读到第一篇有正文的为止 */
  const openNextWritten = async (ids: string[]): Promise<void> => {
    for (const id of ids) {
      const full = await window.api.chapters.get(id)
      if (full && full.content.trim()) {
        setAutoStartNext(true)
        setReader(full)
        return
      }
    }
    toast('info', '后面还没有写好的章节，连读已停止')
  }

  // 自动连读切到新一章后，等它的朗读队列准备好就开始读
  useEffect(() => {
    if (!autoStartNext || !reader || !readAloud.spokenCount) return
    setAutoStartNext(false)
    readAloud.playAll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStartNext, reader, readAloud.spokenCount])

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-24 text-sm text-mist-400">
        <Loader2 size={15} className="animate-spin" /> 加载章节…
      </div>
    )
  }

  const readerModal = (
    <Modal
      open={!!reader}
      title={reader ? (book.workType === 'short' ? reader.title : `第 ${reader.chapterNo} 章 · ${reader.title}`) : ''}
      subtitle={reader ? `${reader.wordCount} 字 · ${cnStatus(reader.status)} · ${fmtTime(reader.updatedAt)}` : ''}
      onClose={() => setReader(null)}
      width="max-w-3xl"
      scrollKey="reader"
      toolbar={reader ? <ReadAloudPanel controller={readAloud} collapsed={aloudCollapsed} onToggleCollapsed={() => setAloudCollapsed(!aloudCollapsed)} /> : undefined}
      footer={
        <>
          <button className="btn-ghost" onClick={() => setReader(null)}>
            关闭
          </button>
          <button
            className="btn-ghost"
            onClick={() => {
              if (!reader) return
              void navigator.clipboard.writeText(reader.content).then(() => toast('success', '已复制正文'))
            }}
          >
            <Copy size={14} /> 复制
          </button>
          <button
            className="btn-primary"
            onClick={() => {
              if (!reader) return
              const id = reader.id
              setReader(null)
              navigate('editor', { bookId: book.id, chapterId: id })
            }}
          >
            <PenLine size={14} /> 修改
          </button>
        </>
      }
    >
      {reader && <ReadAloudText controller={readAloud} />}
    </Modal>
  )

  /* ---------------- 短故事：单篇视图 ---------------- */
  if (book.workType === 'short') {
    const ch = chapters.find((c) => c.chapterNo === 1)
    const written = (ch?.wordCount || 0) > 0
    return (
      <div className="mx-auto max-w-[880px] px-6 py-6">
        <div className="panel p-6">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="font-serif-cn text-[19px] font-semibold text-fg">{book.title}</div>
              <div className="mt-1 flex items-center gap-2 text-[10.5px] text-fg/30">
                <span>短故事</span>
                <span>·</span>
                <span>{written ? `${ch!.wordCount} 字` : '未成篇'}</span>
                {ch?.summary && (
                  <>
                    <span>·</span>
                    <span className="text-ok">已入记忆库</span>
                  </>
                )}
                {written && (
                  <>
                    <span>·</span>
                    {/* 还有没解决的问题时不说"已审校"，避免和"N 个问题未解决"互相矛盾 */}
                    {(ch!.reviewDoneAt || 0) > 0 && !openCountByChapter.has(ch!.chapterNo) ? (
                      <span className="text-ok">已审校</span>
                    ) : (
                      <span className="text-warn">待审校</span>
                    )}
                  </>
                )}
                {ch && (
                  <>
                    <span>·</span>
                    <span>{new Date(ch.updatedAt).toLocaleString('zh-CN', { hour12: false })}</span>
                  </>
                )}
              </div>
            </div>
            <div className="flex shrink-0 gap-1.5">
              {written && (
                <button className="btn-ghost btn-sm" disabled={readerBusy} onClick={() => void openReader(ch!.id)}>
                  <BookOpen size={13} /> 阅读全文
                </button>
              )}
              {written && (ch!.reviewDoneAt || 0) === 0 && (
                <button className="btn-ghost btn-sm" disabled={locked} onClick={() => void reviewPending()}>
                  {busy === 'review' ? <Loader2 size={13} className="animate-spin" /> : <ShieldCheck size={13} />} 补审
                </button>
              )}
              {written && (
                <button className="btn-ghost btn-sm" onClick={() => navigate('editor', { bookId: book.id, chapterId: ch!.id })}>
                  <PenLine size={13} /> 编辑全文
                </button>
              )}
              <button
                className="btn-primary btn-sm"
                disabled={locked}
                onClick={() => {
                  if (written && !window.confirm('重写会覆盖当前全文，确定继续？')) return
                  void write(1)
                }}
              >
                {busy ? <Loader2 size={13} className="animate-spin" /> : written ? <RefreshCw size={13} /> : <Sparkles size={13} />}
                {written ? '重写全文' : '写完整篇'}
              </button>
            </div>
          </div>

          {written ? (
            <p className="mt-4 line-clamp-6 font-serif-cn text-[13px] leading-[1.9] text-fg/55">
              {ch?.summary || '（暂无摘要）'}
            </p>
          ) : (
            <p className="mt-4 text-[12px] leading-relaxed text-fg/30">
              短故事不分章：AI 会按 7 拍结构一次性写完整篇，开头即冲突，结尾必须闭合。生成后可在这里直接编辑。
            </p>
          )}
        </div>
        <div className="mt-3 text-center text-[11px] text-fg/20">
          想调整结构？到「结构」页重新生成 7 拍，再回这里重写全文。
        </div>
        {readerModal}
      </div>
    )
  }

  // 待审校的章节：有正文、但没有"已审校"的标记，或者还有没解决的问题（两种都算，数字才和每一行的显示一致）
  const needsReview = chapters.filter(
    (c) => c.status !== 'planned' && c.wordCount > 0 && (!(c.reviewDoneAt || 0) || openCountByChapter.has(c.chapterNo))
  ).length

  return (
    <div className="mx-auto max-w-[1100px] px-6 py-5">
      <div className="glass mb-4 flex flex-wrap items-center gap-2 px-4 py-2.5">
        <div className="text-[12px] text-fg/35">
          共 {chapters.length} 章 · 待写细纲 {pending.length} 章
          {needsReview > 0 && <span className="text-warn"> · 待审校 {needsReview} 章</span>}
        </div>
        <div className="flex-1" />
        {/* 章节很多时，靠滚动找某一章要翻很久：输入章号直接跳过去 */}
        {needsJump && (
          <input
            className="input !w-28 !py-1 text-[12px]"
            value={jumpTo}
            inputMode="numeric"
            placeholder="跳到第几章"
            aria-label="跳到第几章"
            onChange={(e) => setJumpTo(e.target.value.replace(/[^\d]/g, ''))}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return
              const no = Number(jumpTo)
              if (no > 0) {
                // 那一章可能在收起的一组里：先展开，再滚动过去
                if (needsFolding && !filtering) {
                  revealGroup(no)
                  window.setTimeout(() => jumpToChapter(no), 50)
                } else {
                  jumpToChapter(no)
                }
              }
            }}
          />
        )}
        {/* 搜索和"只看待审校"不管有多少章都显示：哪怕只有二十来章，想找"还需要审校的那几章"时也用得上 */}
        <input
          className="input !w-36 !py-1 text-[12px]"
          value={search}
          placeholder="搜标题或章号"
          aria-label="搜标题或章号"
          onChange={(e) => setSearch(e.target.value)}
        />
        {needsReview > 0 && (
          <button
            className={`btn-sm ${onlyReview ? 'btn-primary' : 'btn-ghost'}`}
            aria-pressed={onlyReview}
            title="只列出还需要审校的章节"
            onClick={() => setOnlyReview((v) => !v)}
          >
            <ShieldCheck size={13} /> 只看待审校
          </button>
        )}
        {needsReview > 0 && (
          <button
            className="btn-ghost btn-sm"
            disabled={locked}
            // 待审校的章节很多时，一次全部补审要花很多时间和费用，先提醒
            onClick={() => {
              if (needsReview > 50 && !window.confirm(`有 ${needsReview} 章需要审校，全部补审会依次调用模型，需要较长时间并产生相应费用。现在开始吗？`)) return
              void reviewPending()
            }}
          >
            {busy === 'review' ? <Loader2 size={13} className="animate-spin" /> : <ShieldCheck size={13} />} 补审 {needsReview} 章
          </button>
        )}
        <button className="btn-ghost btn-sm" onClick={() => void load()}>
          <RefreshCw size={13} /> 刷新
        </button>
        <button className="btn-ghost btn-sm" disabled={locked} onClick={() => void genOutlines()}>
          {busy === 'outline' ? <Loader2 size={13} className="animate-spin" /> : <ListPlus size={13} />} 生成 20 章细纲
        </button>
        <button className="btn-primary btn-sm" disabled={locked} onClick={() => void write()}>
          {locked && !busy ? <Loader2 size={13} className="animate-spin" /> : busy === 'write' ? <Loader2 size={13} className="animate-spin" /> : <Wand2 size={13} />} 写下一章
        </button>
      </div>

      <div className="mb-3">
        <DeAiBatchPanel book={book} onChanged={onChanged} />
      </div>

      {chapters.length === 0 && pending.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon={<FileText size={40} />}
            title="还没有章节"
            desc="先生成细纲，或直接让 AI 写第一章。写作前会自动检索设定库与伏笔。"
            action={
              <button className="btn-primary" disabled={locked} onClick={() => void write()}>
                <Sparkles size={14} /> 生成第一章
              </button>
            }
          />
        </div>
      ) : (
        <div ref={listRef} className="space-y-2">
          {/* 章节多时按组折叠：默认只展开最新的一组，点组头展开或收起。搜索、筛选时全部展开 */}
          {groups.map(([start, list]) => {
            const shown = list.filter(matches)
            if (!shown.length) return null
            const end = start + GROUP_SIZE - 1
            const isOpen = !needsFolding || filtering || expanded.has(start)
            const needReview = list.filter((c) => c.status !== 'planned' && c.wordCount > 0 && (!(c.reviewDoneAt || 0) || openCountByChapter.has(c.chapterNo))).length
            const toggleGroup = (): void => {
              const next = new Set(expanded)
              if (next.has(start)) next.delete(start)
              else next.add(start)
              setOpenGroups(next)
            }
            return (
              <div key={start} className="space-y-1.5">
                {needsFolding && (
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-xl border border-line/8 bg-panel/60 px-4 py-2 text-left transition hover:bg-panel/90"
                    aria-expanded={isOpen}
                    onClick={toggleGroup}
                  >
                    <span className="text-[12px] text-accent/90">{isOpen ? '收起' : '展开'}</span>
                    <span className="text-[12px] text-fg/45">第 {start}～{end} 章</span>
                    <span className="text-[11px] text-fg/30">已写 {list.length} 章</span>
                    {needReview > 0 && <span className="text-[11px] text-warn">待审校 {needReview} 章</span>}
                    <span className="text-[11px] text-fg/30">{list[0].title}{list.length > 1 ? ' ～ ' + list[list.length - 1].title : ''}</span>
                  </button>
                )}
                {isOpen &&
                  shown.map((c) => (
                                <div
                                  key={c.id}
                                  role="button"
                                  tabIndex={0}
                                  data-chapter-no={c.chapterNo}
                                  className="glass group flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition hover:border-accent/25 hover:bg-panel/90"
                                  onClick={() => void openReader(c.id)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault()
                                      void openReader(c.id)
                                    }
                                  }}
                                >
                                  {/* 章号一格要放得下"第 10000 章"，并且不换行：宽度不够时四位数章号会被挤成两行 */}
                                  <div className="w-[5.5em] shrink-0 whitespace-nowrap font-serif-cn text-[13px] text-fg/35">第 {c.chapterNo} 章</div>
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate text-[13.5px] text-fg/85">{c.title}</div>
                                    <div className="mt-0.5 flex items-center gap-2 text-[10.5px] text-fg/25">
                                      <StatusDot status={c.status} />
                                      {/* 开头只标出需要留意的章节（待写、中断的草稿、已发布）；
                                          "已生成 / 已定稿"不再单独显示，审校状态在后面只显示一次，避免出现"已定稿 · 待审校" */}
                                      {(c.status === 'planned' || c.status === 'published') && (
                                        <>
                                          <span className={c.status === 'published' ? 'text-info' : ''}>
                                            {c.status === 'planned' ? (c.wordCount > 0 ? '中断草稿' : '待写') : '已发布'}
                                          </span>
                                          <span>·</span>
                                        </>
                                      )}
                                      <span>{c.wordCount} 字</span>
                                      <span>·</span>
                                      <span>{fmtTime(c.updatedAt)}</span>
                                      {c.summary && (
                                        <>
                                          <span>·</span>
                                          <span className="text-ok">已入记忆库</span>
                                        </>
                                      )}
                                      {c.status !== 'planned' && c.wordCount > 0 && (
                                        <>
                                          <span>·</span>
                                          {/* 还有没解决的问题时不说"已审校"，否则会和"N 个问题未解决"互相矛盾 */}
                                          {(c.reviewDoneAt || 0) > 0 && !openCountByChapter.has(c.chapterNo) ? (
                                            <span className="text-ok">已审校</span>
                                          ) : (
                                            <span className="text-warn">待审校</span>
                                          )}
                                        </>
                                      )}
                                      {openCountByChapter.has(c.chapterNo) ? (
                                        <>
                                          <span>·</span>
                                          <span className="text-warn">{openCountByChapter.get(c.chapterNo)} 个问题未解决</span>
                                        </>
                                      ) : noteByChapter.has(c.chapterNo) ? (
                                        <>
                                          <span>·</span>
                                          <span className="text-fg/45" title={noteByChapter.get(c.chapterNo)!.content}>
                                            有审校记录
                                          </span>
                                        </>
                                      ) : null}
                                      {(c.deaiDoneAt || 0) > 0 && (
                                        <>
                                          <span>·</span>
                                          <span className="text-info">已去AI味</span>
                                        </>
                                      )}
                                    </div>
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    <span className="flex items-center gap-1 text-[11px] text-fg/25 transition group-hover:text-accent/80">
                                      <BookOpen size={13} /> 阅读
                                    </span>
                                    <button
                                      className="btn-ghost btn-sm"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        navigate('editor', { bookId: book.id, chapterId: c.id })
                                      }}
                                    >
                                      <PenLine size={12} /> 修改
                                    </button>
                                  </div>
                                </div>

                  ))}
              </div>
            )
          })}

          {/* 还没写的章节也跟着搜索词走：搜某一章时，不该再把所有没写的都列出来 */}
          {pending.filter((o) => !keyword || `${o.seq} ${o.title}`.includes(keyword)).slice(0, 12).map((o) => (
            <div
              key={o.seq}
              className="flex items-center gap-3 rounded-xl border border-dashed border-line/15 bg-panel/75 px-4 py-3 backdrop-blur-md"
            >
              <div className="w-14 shrink-0 font-serif-cn text-[13px] text-fg/20">第 {o.seq} 章</div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] text-fg/45">{o.title}（未写）</div>
                <div className="mt-0.5 line-clamp-1 text-[10.5px] text-fg/25">{o.beats.join(' / ') || o.goal}</div>
              </div>
              <button className="btn-ghost btn-sm" disabled={locked} onClick={() => void write(o.seq)}>
                {busy === `w${o.seq}` ? <Loader2 size={12} className="animate-spin" /> : <Wand2 size={12} />} 写这章
              </button>
            </div>
          ))}
          {pending.filter((o) => !keyword || `${o.seq} ${o.title}`.includes(keyword)).length > 12 && (
            <div className="py-2 text-center text-[11px] text-fg/25">
              还有 {pending.filter((o) => !keyword || `${o.seq} ${o.title}`.includes(keyword)).length - 12} 章细纲未展开…
            </div>
          )}
        </div>
      )}
      {readerModal}
    </div>
  )
}
