import { useCallback, useEffect, useState } from 'react'
import { BookmarkCheck, Database, Loader2, Plus, Search, Sparkles, Wand2 } from 'lucide-react'
import type { Book, Foreshadowing, MemoryOverview, StyleProfile, VolumeSummary } from '@shared/types'
import { useApp } from '../store/useApp'
import { EmptyState, Field, Modal, Spinner, Stat } from './ui'
import { cnStatus, fmtTime, fmtWords } from '../lib/format'

interface Hit {
  refType: string
  refId: string
  chapterNo: number
  title: string
  text: string
  score: number
  sources: string[]
}

export default function MemoryTab({
  book,
  onChanged,
  overview
}: {
  book: Book
  onChanged: () => void
  overview: MemoryOverview | null
}): React.ReactNode {
  const toast = useApp((s) => s.toast)
  const dataVersion = useApp((s) => s.dataVersion)
  const [fs, setFs] = useState<Foreshadowing[]>([])
  const [volumes, setVolumes] = useState<VolumeSummary[]>([])
  const [facts, setFacts] = useState<{ total: number; items: { id: string; content: string; chapterNo: number }[] }>({ total: 0, items: [] })
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<Hit[]>([])
  const [searching, setSearching] = useState(false)
  const [rebuilding, setRebuilding] = useState(false)
  const [fsDraft, setFsDraft] = useState<{ name: string; note: string; planted: number; resolve: number } | null>(null)
  const [styleOpen, setStyleOpen] = useState(false)
  const [sample, setSample] = useState('')
  const [styleBusy, setStyleBusy] = useState(false)
  const [style, setStyle] = useState<StyleProfile | null>(book.styleProfile)

  const load = useCallback(async () => {
    const [f, v, factsPage] = await Promise.all([
      window.api.memory.foreshadowing(book.id),
      window.api.memory.volumes(book.id),
      window.api.memory.facts(book.id)
    ])
    setFs(f)
    setVolumes(v)
    setFacts(factsPage)
  }, [book.id])

  const removeFact = async (id: string): Promise<void> => {
    if (!window.confirm('删掉这条事实？后面的章节就不会再看到它。')) return
    try {
      setFacts(await window.api.memory.removeFact(book.id, id))
      onChanged()
    } catch (err) {
      toast('error', `删除失败：${(err as Error).message}`)
    }
  }

  useEffect(() => {
    void load()
  }, [load, dataVersion])

  // 计划回收的章号已经写过了却还没回收：与写作时注入上下文的判断保持一致
  const isOverdue = (f: Foreshadowing): boolean =>
    f.status === 'open' && f.resolveByChapterNo > 0 && (overview?.chapterCount ?? 0) > f.resolveByChapterNo

  const search = async (): Promise<void> => {
    if (!q.trim()) return
    setSearching(true)
    try {
      setHits((await window.api.memory.search(book.id, q.trim())) as Hit[])
    } catch (err) {
      toast('error', `检索失败：${(err as Error).message}`)
    } finally {
      setSearching(false)
    }
  }

  const rebuild = async (): Promise<void> => {
    setRebuilding(true)
    try {
      const n = await window.api.memory.rebuild(book.id)
      toast('success', `已重新整理 ${n} 章的记忆`)
      onChanged()
    } catch (err) {
      toast('error', `重建失败：${(err as Error).message}`)
    } finally {
      setRebuilding(false)
    }
  }

  const addFs = async (): Promise<void> => {
    if (!fsDraft?.name.trim()) return
    try {
      const list = await window.api.memory.addForeshadowing({
        bookId: book.id,
        name: fsDraft.name.trim(),
        note: fsDraft.note,
        plantedChapterNo: fsDraft.planted,
        resolveByChapterNo: fsDraft.resolve
      })
      setFs(list)
      setFsDraft(null)
      toast('success', '伏笔已记录')
    } catch (err) {
      toast('error', `保存失败：${(err as Error).message}`)
    }
  }

  const resolveFs = async (name: string): Promise<void> => {
    const list = await window.api.memory.resolveForeshadowing(book.id, name)
    setFs(list)
    toast('success', `「${name}」已标记回收`)
  }

  const extract = async (): Promise<void> => {
    if (sample.trim().length < 100) {
      toast('error', '样章至少 100 字，建议 800~3000 字')
      return
    }
    setStyleBusy(true)
    try {
      const s = await window.api.memory.extractStyle(sample)
      if (!s) throw new Error('模型未返回有效结果')
      setStyle(s)
      await window.api.books.update(book.id, { styleProfile: s })
      toast('success', '文风卡已保存，后续章节将按此风格生成')
      onChanged()
    } catch (err) {
      toast('error', `提取失败：${(err as Error).message}`)
    } finally {
      setStyleBusy(false)
    }
  }

  return (
    <div className="mx-auto max-w-[1100px] px-6 py-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat value={overview?.chapterCount ?? 0} label="已记住的章节" />
        <Stat value={overview?.vectorCount ?? 0} label="可查找的记忆条目" />
        <Stat value={`${overview?.openForeshadowing ?? 0}`} label="待回收伏笔" />
        <Stat value={fmtWords(overview?.wordCount ?? 0)} label="总字数" />
      </div>

      <div className="mt-5 grid gap-4 lg:grid-cols-[1.1fr_0.9fr]">
        <div className="panel p-4">
          <div className="mb-2.5 flex items-center justify-between">
            <div className="section-title">在书里查找过去的情节</div>
            <button
              className="btn-ghost btn-sm"
              disabled={rebuilding}
              title="把每一章的摘要重新整理一遍。正常使用不需要点；章节内容改动很多或查找结果明显不对时可以用"
              onClick={() => void rebuild()}
            >
              {rebuilding ? <Loader2 size={12} className="animate-spin" /> : <Database size={12} />} 重新整理记忆
            </button>
          </div>
          <div className="flex gap-2">
            <input
              className="input"
              placeholder="比如：主角第一次见到师父时发生了什么？"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void search()}
            />
            <button className="btn-primary btn-sm shrink-0" disabled={searching} onClick={() => void search()}>
              {searching ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />} 检索
            </button>
          </div>
          <div className="mt-3 space-y-2">
            {hits.length === 0 ? (
              <p className="py-6 text-center text-[11.5px] text-fg/25">
                输入一段话，比如某个人物或某件东西，软件会在已写的内容里找出相关的章节。
              </p>
            ) : (
              hits.map((h) => (
                <div key={`${h.refType}-${h.refId}`} className="rounded-lg border border-line/6 bg-fg/[0.02] p-2.5">
                  <div className="flex items-center gap-2 text-[11.5px] text-fg/70">
                    <span className="text-accent/80">{h.refType === 'chapter' ? `第${h.chapterNo}章` : '设定'}</span>
                    <span className="truncate">{h.title}</span>
                  </div>
                  <p className="select-text mt-1 line-clamp-3 text-[11.5px] leading-relaxed text-fg/40">{h.text}</p>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="space-y-4">
          <div className="panel p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <div className="section-title">伏笔台账</div>
              <button className="btn-ghost btn-sm" onClick={() => setFsDraft({ name: '', note: '', planted: 0, resolve: 0 })}>
                <Plus size={12} /> 记录伏笔
              </button>
            </div>
            {fs.length === 0 ? (
              <p className="py-4 text-center text-[11.5px] text-fg/25">AI 会在写作时自动登记新伏笔，也可以手动补录。</p>
            ) : (
              <div className="space-y-1.5">
                {/* 逾期未回收的伏笔排在最前面：写作时会被重点提醒，界面上也要一眼看到 */}
                {[...fs]
                  .sort((a, b) => Number(isOverdue(b)) - Number(isOverdue(a)))
                  .map((f) => {
                    const overdue = isOverdue(f)
                    return (
                      <div
                        key={f.id}
                        className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 ${overdue ? 'border-warn/40 bg-warn/[0.06]' : 'border-line/6 bg-fg/[0.02]'}`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 text-[12px] text-fg/75">
                            {f.status === 'open' ? <Sparkles size={11} className="text-accent/70" /> : <BookmarkCheck size={11} className="text-ok" />}
                            <span className="truncate">{f.name}</span>
                            {f.kind && (
                              <span className="shrink-0 rounded border border-line/10 px-1 text-[10px] text-fg/35">{f.kind}</span>
                            )}
                            {overdue && <span className="shrink-0 text-[10px] font-medium text-warn">逾期未回收</span>}
                            <span className="text-[10px] text-fg/25">{cnStatus(f.status)}</span>
                          </div>
                          <div className="mt-0.5 text-[10px] text-fg/25">
                            第{f.plantedChapterNo || '?'}章埋 · 计划第{f.resolveByChapterNo || '?'}章前回收
                            {f.note ? ` · ${f.note}` : ''}
                          </div>
                        </div>
                        {f.status === 'open' && (
                          <button className="shrink-0 text-[10px] text-ok hover:text-ok" onClick={() => void resolveFs(f.name)}>
                            标记回收
                          </button>
                        )}
                      </div>
                    )
                  })}
              </div>
            )}
          </div>

          <div className="panel p-4">
            <div className="mb-2 flex items-center justify-between">
              <div className="section-title">既定事实</div>
              <span className="text-[11px] text-fg/35">
                共 {facts.total} 条{facts.total > facts.items.length ? `，显示最近 ${facts.items.length} 条` : ''}
              </span>
            </div>
            <p className="mb-2 text-[11px] leading-relaxed text-fg/30">
              写作时这些会作为"不能违背的事实"交给 AI。记错的可以删掉，删掉后后面的章节不会再看到它。
            </p>
            {facts.items.length === 0 ? (
              <p className="py-4 text-center text-[11.5px] text-fg/25">还没有记录事实。写完一章后会自动整理。</p>
            ) : (
              <div className="max-h-[300px] space-y-1 overflow-y-auto pr-1">
                {facts.items.map((f) => (
                  <div key={f.id} className="flex items-start gap-2 rounded-lg border border-line/6 bg-fg/[0.02] px-2.5 py-1.5">
                    <div className="min-w-0 flex-1 text-[11.5px] leading-relaxed text-fg/70">
                      {f.chapterNo > 0 && <span className="mr-1.5 text-[10px] text-fg/30">第{f.chapterNo}章</span>}
                      {f.content}
                    </div>
                    <button className="shrink-0 text-[10px] text-danger/70 hover:text-danger" onClick={() => void removeFact(f.id)}>
                      删除
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="panel p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <div className="section-title">文风卡</div>
              <button
                className="btn-ghost btn-sm"
                onClick={() => {
                  setSample('')
                  setStyleOpen(true)
                }}
              >
                <Wand2 size={12} /> 样章提取
              </button>
            </div>
            {style ? (
              <div className="space-y-1 text-[11.5px] leading-relaxed text-fg/55">
                <div>基调：{style.tone}</div>
                <div>视角：{style.pov}</div>
                <div>句式：{style.sentence}</div>
                <div>对白：{style.dialogue}</div>
                <div>节奏：{style.pacing}</div>
                {style.taboos.length > 0 && <div>禁忌：{style.taboos.join('、')}</div>}
              </div>
            ) : (
              <p className="text-[11.5px] leading-relaxed text-fg/25">
                贴一段你满意的样章，AI 会提取基调、句式、对白与节奏，作为后续章节的写作约束。
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="panel mt-4 p-4">
        <div className="section-title mb-2.5">各卷剧情概要</div>
        {volumes.length === 0 ? (
          <p className="text-[11.5px] text-fg/25">每 100 章算一卷。写作时会自动把每一卷的剧情整理成一段概要，写到后面几章时，AI 靠这些概要记得前面的故事。</p>
        ) : (
          <div className="space-y-2">
            {volumes.map((v) => (
              <div key={v.volumeNo} className="rounded-lg border border-line/6 bg-fg/[0.02] p-3">
                <div className="mb-1 flex items-center justify-between text-[11.5px] text-fg/60">
                  <span>第 {v.volumeNo} 卷</span>
                  <span className="text-[10px] text-fg/20">{fmtTime(v.updatedAt)}</span>
                </div>
                <p className="select-text whitespace-pre-wrap text-[11.5px] leading-relaxed text-fg/40">{v.content}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      <Modal
        open={!!fsDraft}
        title="记录伏笔"
        onClose={() => setFsDraft(null)}
        width="max-w-lg"
        footer={
          <>
            <button className="btn-ghost" onClick={() => setFsDraft(null)}>
              取消
            </button>
            <button className="btn-primary" onClick={() => void addFs()}>
              保存
            </button>
          </>
        }
      >
        {fsDraft && (
          <div className="space-y-3">
            <Field label="伏笔名称">
              <input className="input" value={fsDraft.name} onChange={(e) => setFsDraft({ ...fsDraft, name: e.target.value })} />
            </Field>
            <Field label="说明">
              <textarea className="textarea min-h-[80px]" value={fsDraft.note} onChange={(e) => setFsDraft({ ...fsDraft, note: e.target.value })} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="埋设章号">
                <input type="number" className="input" value={fsDraft.planted} onChange={(e) => setFsDraft({ ...fsDraft, planted: Number(e.target.value) })} />
              </Field>
              <Field label="计划回收章号">
                <input type="number" className="input" value={fsDraft.resolve} onChange={(e) => setFsDraft({ ...fsDraft, resolve: Number(e.target.value) })} />
              </Field>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={styleOpen}
        title="从样章提取文风"
        subtitle="建议粘贴 800~3000 字你认可的文风样本"
        onClose={() => setStyleOpen(false)}
        footer={
          <>
            <button className="btn-ghost" onClick={() => setStyleOpen(false)}>
              取消
            </button>
            <button className="btn-primary" disabled={styleBusy} onClick={() => void extract()}>
              {styleBusy ? <Loader2 size={14} className="animate-spin" /> : <Wand2 size={14} />} 提取并保存
            </button>
          </>
        }
      >
        <textarea
          className="textarea min-h-[260px] font-serif-cn text-[13px]"
          placeholder="粘贴样章…"
          value={sample}
          onChange={(e) => setSample(e.target.value)}
        />
      </Modal>
    </div>
  )
}
