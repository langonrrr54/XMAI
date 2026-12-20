import { useEffect, useMemo, useState } from 'react'
import { ArrowRight, BookOpen, Check, ImagePlus, Loader2, Search, Sparkles, UploadCloud } from 'lucide-react'
import type { Book } from '@shared/types'
import { useApp } from '../store/useApp'
import CoverThumb from '../components/CoverThumb'
import { EmptyState } from '../components/ui'

type Filter = 'all' | 'missing' | 'ready'
interface Candidate {
  bookId: string
  token: string
  dataUrl: string
  model: string
}

export default function CoverWorkbenchPage(): React.ReactNode {
  const books = useApp((s) => s.books)
  const activeBookId = useApp((s) => s.bookId)
  const settings = useApp((s) => s.settings)
  const setSettings = useApp((s) => s.setSettings)
  const dataVersion = useApp((s) => s.dataVersion)
  const refreshBooks = useApp((s) => s.refreshBooks)
  const navigate = useApp((s) => s.navigate)
  const toast = useApp((s) => s.toast)
  const [selectedId, setSelectedId] = useState<string | null>(activeBookId)
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [savedCover, setSavedCover] = useState<string | null>(null)
  const [candidate, setCandidate] = useState<Candidate | null>(null)
  const [brief, setBrief] = useState('')
  const [penNameDraft, setPenNameDraft] = useState(settings?.fanqie.penName || '')
  const [busy, setBusy] = useState<'generate' | 'adopt' | 'upload' | ''>('')

  const filteredBooks = useMemo(() => {
    const q = query.trim().toLocaleLowerCase()
    return books.filter((book) => {
      const hasCover = Boolean(book.coverPath)
      if (filter === 'missing' && hasCover) return false
      if (filter === 'ready' && !hasCover) return false
      return !q || `${book.title} ${book.genre} ${(book.tags || []).join(' ')}`.toLocaleLowerCase().includes(q)
    })
  }, [books, filter, query])

  useEffect(() => {
    if (selectedId && books.some((book) => book.id === selectedId)) return
    setSelectedId(activeBookId && books.some((book) => book.id === activeBookId) ? activeBookId : books[0]?.id || null)
  }, [activeBookId, books, selectedId])

  useEffect(() => {
    if (filteredBooks.some((book) => book.id === selectedId)) return
    if (filteredBooks.length) setSelectedId(filteredBooks[0].id)
  }, [filteredBooks, selectedId])

  const selectedBook = books.find((book) => book.id === selectedId) || null
  const activeCandidate = candidate?.bookId === selectedBook?.id ? candidate : null
  const hasCandidate = !!activeCandidate
  const preview = activeCandidate?.dataUrl || savedCover
  const imageModel = settings?.model.models.image?.trim() || ''
  const penName = settings?.fanqie.penName?.trim() || ''
  const coveredCount = books.filter((book) => Boolean(book.coverPath)).length

  useEffect(() => {
    let alive = true
    setSavedCover(null)
    if (!selectedBook?.coverPath) return () => { alive = false }
    void window.api.cover.read(selectedBook.id).then((dataUrl) => {
      if (alive) setSavedCover(dataUrl)
    }).catch(() => {
      if (alive) setSavedCover(null)
    })
    return () => { alive = false }
  }, [selectedBook?.id, selectedBook?.coverPath, dataVersion])

  const generate = async (): Promise<void> => {
    if (!selectedBook) return
    if (!imageModel) {
      toast('info', '请先到设置 → 模型接入里填写绘图模型，再回来生成封面')
      return
    }
    if (!penName) {
      toast('info', '请先到设置 → 番茄后台填写作者笔名，封面需要显示笔名')
      return
    }
    setBusy('generate')
    try {
      const result = await window.api.cover.generate(selectedBook.id, brief)
      setCandidate({ bookId: selectedBook.id, ...result })
      toast('success', '封面已生成，确认预览后再采用')
    } catch (err) {
      toast('error', `封面生成失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  const adopt = async (): Promise<void> => {
    if (!selectedBook || !activeCandidate) return
    setBusy('adopt')
    try {
      const result = await window.api.cover.adopt(selectedBook.id, activeCandidate.token)
      setSavedCover(result.dataUrl)
      setCandidate(null)
      await refreshBooks()
      toast('success', `《${selectedBook.title}》的封面已更新`)
    } catch (err) {
      toast('error', `采用封面失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  const upload = async (): Promise<void> => {
    if (!selectedBook) return
    setBusy('upload')
    try {
      const result = await window.api.cover.pick(selectedBook.id)
      if (!result) return
      setCandidate(null)
      setSavedCover(result.dataUrl)
      await refreshBooks()
      toast(result.warning ? 'info' : 'success', result.warning ? `图片已设为封面。${result.warning}` : '图片已设为封面')
    } catch (err) {
      toast('error', `导入封面失败：${(err as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  useEffect(() => {
    setPenNameDraft(settings?.fanqie.penName || '')
  }, [settings?.fanqie.penName])

  const savePenName = async (): Promise<void> => {
    const value = penNameDraft.trim()
    try {
      const current = useApp.getState().settings
      if (!current) throw new Error('设置尚未加载，请稍后重试')
      const saved = await window.api.settings.save({ fanqie: { ...current.fanqie, penName: value } })
      setSettings(saved)
      setPenNameDraft(value)
      toast('success', value ? '作者笔名已保存' : '作者笔名已清空')
    } catch (err) {
      toast('error', `保存笔名失败：${(err as Error).message}`)
    }
  }

  if (!books.length) {
    return (
      <div className="mx-auto max-w-[1100px] px-8 py-7">
        <div className="panel">
          <EmptyState
            icon={<ImagePlus size={40} />}
            title="先创建一本作品"
            desc="封面工作台会根据作品的书名、题材和简介生成匹配的封面。"
            action={<button className="btn-primary" onClick={() => navigate('library')}>去书库创建作品 <ArrowRight size={14} /></button>}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-[1440px] px-7 py-7">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-accent">
            <Sparkles size={16} />
            <span className="text-[11px] font-semibold uppercase tracking-[0.18em]">AI COVER STUDIO</span>
          </div>
          <h1 className="mt-1 font-serif-cn text-[25px] font-semibold tracking-wide text-fg">封面工作台</h1>
          <p className="mt-1.5 text-[12.5px] text-mist-400">根据作品设定生成封面，预览满意后再应用到书库。</p>
        </div>
        <div className="flex gap-2 text-[11px] text-fg/45">
          <span className="rounded-lg border border-line/10 bg-panel/70 px-3 py-2">作品 {books.length} 本</span>
          <span className="rounded-lg border border-line/10 bg-panel/70 px-3 py-2">已有封面 {coveredCount} 本</span>
        </div>
      </header>

      <div className="mt-6 grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_390px]">
        <section className="min-w-0">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <label className="relative min-w-[210px] flex-1">
              <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg/30" />
              <input className="input w-full pl-9" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索书名、题材或标签" />
            </label>
            {([
              ['all', '全部作品'],
              ['missing', '待生成'],
              ['ready', '已有封面']
            ] as [Filter, string][]).map(([key, label]) => (
              <button key={key} className={`rounded-lg px-3 py-2 text-[11.5px] transition ${filter === key ? 'bg-accent/15 text-accent' : 'bg-panel/70 text-fg/45 hover:text-fg/75'}`} onClick={() => setFilter(key)}>
                {label}
              </button>
            ))}
          </div>

          {filteredBooks.length ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 2xl:grid-cols-4">
              {filteredBooks.map((book) => {
                const active = book.id === selectedBook?.id
                return (
                  <button
                    key={book.id}
                    className={`group overflow-hidden rounded-xl border text-left transition ${active ? 'border-accent/65 bg-accent/8 shadow-lg shadow-accent/8' : 'border-line/10 bg-panel/80 hover:border-accent/30'}`}
                    onClick={() => setSelectedId(book.id)}
                  >
                    <div className="relative aspect-[3/4] overflow-hidden bg-black/30">
                      <CoverThumb book={book} />
                      <div className="absolute left-2 top-2 rounded-md bg-black/55 px-2 py-1 text-[9px] text-white/80 backdrop-blur">
                        {book.workType === 'short' ? '短故事' : '长篇小说'}
                      </div>
                      {active && <div className="absolute right-2 top-2 grid h-6 w-6 place-items-center rounded-full bg-accent text-accent-fg"><Check size={13} /></div>}
                    </div>
                    <div className="px-3 py-2.5">
                      <div className="truncate font-serif-cn text-[12px] font-medium text-fg/85">{book.title}</div>
                      <div className="mt-1 truncate text-[10px] text-fg/35">{book.genre || '未分类'} · {book.coverPath ? '已设置封面' : '暂无封面'}</div>
                    </div>
                  </button>
                )
              })}
            </div>
          ) : (
            <div className="panel flex min-h-48 items-center justify-center text-[12px] text-fg/35">没有符合筛选条件的作品</div>
          )}
        </section>

        {selectedBook && (
          <aside className="panel overflow-hidden p-4 xl:sticky xl:top-5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="section-title">封面预览</div>
                <div className="mt-1 truncate text-[12px] text-fg/55">{selectedBook.title}</div>
              </div>
              <button className="btn-ghost btn-sm shrink-0" onClick={() => navigate('book', { bookId: selectedBook.id })}>
                创作台 <ArrowRight size={12} />
              </button>
            </div>

            <div className="mx-auto mt-4 w-[min(100%,260px)] overflow-hidden rounded-xl border border-line/12 bg-black/30 shadow-2xl shadow-black/25">
              <div className="relative aspect-[3/4]">
                {preview ? (
                  <img src={preview} alt={`${selectedBook.title}封面预览`} className="absolute inset-0 h-full w-full object-cover" />
                ) : (
                  <div className="absolute inset-0 flex flex-col items-center justify-center bg-gradient-to-br from-[#202532] to-[#10131b] text-white/25">
                    <BookOpen size={32} />
                    <span className="mt-2 px-5 text-center font-serif-cn text-sm text-white/65">{selectedBook.title}</span>
                    <span className="mt-1 text-[10px]">生成后将在这里预览</span>
                  </div>
                )}
                {hasCandidate && (
                  <div className="absolute left-2 top-2 rounded-md bg-black/65 px-2 py-1 text-[9px] text-white/80 backdrop-blur">
                    AI 候选 · {activeCandidate?.model}
                  </div>
                )}
              </div>
            </div>

            <div className="mt-4 rounded-xl border border-line/8 bg-app/35 p-3">
              <label className="mb-1.5 block text-[11px] font-medium text-fg/55">封面作者笔名</label>
              <div className="flex gap-2">
                <input
                  className="input min-w-0 flex-1 text-[11.5px]"
                  value={penNameDraft}
                  maxLength={40}
                  onChange={(event) => setPenNameDraft(event.target.value)}
                  onKeyDown={(event) => { if (event.key === 'Enter') void savePenName() }}
                  placeholder="填写番茄作家后台的准确笔名"
                  aria-label="封面作者笔名"
                />
                <button className="btn-ghost btn-sm shrink-0" disabled={penNameDraft.trim() === (settings?.fanqie.penName || '').trim()} onClick={() => void savePenName()}>
                  保存笔名
                </button>
              </div>
              <p className="mt-1.5 text-[9.5px] leading-relaxed text-fg/30">将用于封面文字排版，并同步保存到「设置 → 番茄后台」。请确保与平台账号笔名一致。</p>
            </div>

            <div className="mt-3 rounded-xl border border-line/8 bg-app/35 p-3">
              <label className="mb-1.5 block text-[11px] font-medium text-fg/55">画面补充描述 <span className="font-normal text-fg/30">· 可选</span></label>
              <textarea
                className="input min-h-[76px] w-full resize-y text-[11.5px] leading-relaxed"
                value={brief}
                onChange={(event) => setBrief(event.target.value)}
                maxLength={1800}
                placeholder="例如：雨夜霓虹、女主背影、冷色调，留出中央标题位置"
              />
              <div className="mt-1 text-right text-[9.5px] text-fg/25">{brief.length}/1800</div>
            </div>

            {(!imageModel || !penName) && (
              <button className="mt-3 w-full rounded-lg border border-amber-400/15 bg-amber-400/6 px-3 py-2 text-left text-[10.5px] leading-relaxed text-amber-200/75" onClick={() => navigate('settings')}>
                {!imageModel && '尚未配置绘图模型。'}{!penName && '尚未填写作者笔名。'} 点此进入设置完成封面生成所需配置。
              </button>
            )}
            {imageModel && penName && <p className="mt-2 text-[10px] text-fg/30">绘图模型：{imageModel} · 笔名：{penName} · 生成可能产生模型服务费用</p>}

            <div className="mt-3 grid grid-cols-2 gap-2">
              <button className="btn-primary justify-center" disabled={!!busy || !imageModel || !penName} onClick={() => void generate()}>
                {busy === 'generate' ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                {busy === 'generate' ? '正在生成…' : hasCandidate ? '重新生成' : 'AI 生成封面'}
              </button>
              <button className="btn-ghost justify-center" disabled={!!busy} onClick={() => void upload()}>
                {busy === 'upload' ? <Loader2 size={14} className="animate-spin" /> : <UploadCloud size={14} />} 上传图片
              </button>
            </div>

            {hasCandidate && (
              <button className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-500/15 px-3 py-2.5 text-[12px] font-medium text-emerald-200 transition hover:bg-emerald-500/22 disabled:opacity-50" disabled={!!busy} onClick={() => void adopt()}>
                {busy === 'adopt' ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
                采用这张封面
              </button>
            )}

            <div className="mt-3 flex items-start gap-2 rounded-lg bg-fg/4 px-3 py-2.5 text-[10px] leading-relaxed text-fg/35">
              <ImagePlus size={13} className="mt-0.5 shrink-0 text-accent/70" />
              <span>成品为 600×800（3:4）JPG，含清晰书名与笔名且不超过 5MB。生成图按原创要求绘制，但采用前请检查文字、画面相似度与版权风险。</span>
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
