import { useEffect, useState } from 'react'
import { BarChart3, Flame, Loader2, RefreshCw, Search } from 'lucide-react'
import type { GenreHeat, GenreHeatReport } from '@shared/types'
import { useApp } from '../store/useApp'

/**
 * 题材热度：番茄排行榜上，每种题材现在有多少人在读。
 * 数据来自番茄公开的排行榜（按题材分榜，每本书标着在读人数），一种题材的热度是它榜单前 10 本书
 * 在读人数的和。男频、女频分开看，从高到低排。
 */
export default function GenreHeatPage(): React.ReactNode {
  const navigate = useApp((s) => s.navigate)
  const toast = useApp((s) => s.toast)
  const [report, setReport] = useState<GenreHeatReport | null>(null)
  const [gender, setGender] = useState<'male' | 'female'>('male')
  const [query, setQuery] = useState('')
  const [metric, setMetric] = useState<'total' | 'average' | 'leader'>('total')
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState('')

  const load = async (refresh: boolean) => {
    setLoading(true)
    setFailed('')
    try {
      setReport(await window.api.app.genreHeat(refresh))
    } catch (err) {
      setFailed((err as Error)?.message || '读取失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load(false)
  }, [])

  const side = report ? (gender === 'male' ? report.male : report.female) : []
  const sideQuery = query.trim().toLocaleLowerCase()
  const filtered = side.filter((h) => !sideQuery || `${h.name} ${h.genre} ${h.books.map((b) => `${b.title} ${b.author}`).join(' ')}`.toLocaleLowerCase().includes(sideQuery))
  const metricValue = (h: GenreHeat): number => metric === 'average' ? h.heat / Math.max(1, h.books.length) : metric === 'leader' ? Math.max(0, ...h.books.map((b) => b.readers)) : h.heat
  const list = filtered.filter((h) => !h.error).sort((a, b) => metricValue(b) - metricValue(a))
  const best = list.reduce((max, h) => Math.max(max, metricValue(h)), 0)
  const broken = side.filter((h) => h.error)
  const when = report ? new Date(report.at) : null
  const readerTotal = list.reduce((sum, h) => sum + h.heat, 0)
  const booksRead = list.reduce((sum, h) => sum + h.books.length, 0)
  const complete = side.filter((h) => !h.error && h.books.length > 0).length

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 px-8 py-7">
      <div>
        <h1 className="text-[20px] font-semibold text-fg">题材热度</h1>
        <p className="mt-1 text-[12.5px] leading-relaxed text-fg/50">
          逐类读取番茄阅读榜，显示榜单前 10 本书的在读人数。可按总在读、单书均值或榜首在读比较，也能搜索题材、书名和作者。
          {report?.until ? ` 榜单${report.until}。` : ''}
          {when ? ` 读取于 ${when.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}。` : ''}
        </p>
      </div>

      {report && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <HeatStat label="当前频道榜单" value={`${side.length} 类`} />
          <HeatStat label="成功读取" value={`${complete} 类`} />
          <HeatStat label="榜单样本书" value={`${booksRead} 本`} />
          <HeatStat label="样本在读合计" value={formatReaders(readerTotal)} />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-1 rounded-lg border border-line/10 bg-fg/[0.03] p-0.5">
          {(['male', 'female'] as const).map((g) => (
            <button
              key={g}
              className={`rounded-md px-4 py-1.5 text-[12.5px] transition ${gender === g ? 'bg-accent/15 text-accent' : 'text-fg/55 hover:text-fg'}`}
              onClick={() => setGender(g)}
            >
              {g === 'male' ? '男频' : '女频'}
            </button>
          ))}
        </div>
        <button
          className="flex items-center gap-1.5 rounded-lg border border-line/10 bg-fg/[0.03] px-3 py-1.5 text-[12px] text-fg/60 transition hover:border-accent/40 hover:text-accent disabled:opacity-50"
          disabled={loading}
          onClick={() => void load(true)}
          title="重新读取番茄排行榜，需要两三分钟"
        >
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
          {loading ? '正在读取…' : '重新读取'}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <label className="relative min-w-[220px] flex-1">
          <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg/30" />
          <input className="input w-full pl-9" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索题材、书名或作者" />
        </label>
        <div className="flex gap-1 rounded-lg border border-line/10 bg-fg/[0.03] p-0.5">
          {([
            ['total', '总在读'], ['average', '单书均值'], ['leader', '榜首在读']
          ] as const).map(([key, label]) => (
            <button key={key} className={`rounded-md px-3 py-1.5 text-[11.5px] transition ${metric === key ? 'bg-accent/15 text-accent' : 'text-fg/45 hover:text-fg'}`} onClick={() => setMetric(key)}>{label}</button>
          ))}
        </div>
      </div>

      {loading && !side.length && (
        <div className="flex items-center justify-center gap-2 py-16 text-[13px] text-fg/50">
          <Loader2 size={16} className="animate-spin text-accent" />
          正在打开番茄的题材排行榜，需要两三分钟…
        </div>
      )}
      {failed && <p className="py-10 text-center text-[13px] text-danger">{failed}</p>}
      {!loading && !failed && !side.length && (
        <p className="py-10 text-center text-[13px] text-fg/50">没有读到番茄的排行榜，请检查网络后点「重新读取」。</p>
      )}

      <div className="space-y-1.5">
        {list.map((h, index) => (
          <GenreRow key={`${h.gender}-${h.id}`} heat={h} rank={index + 1} best={best} metricValue={metricValue(h)} metric={metric} onWrite={() => navigate('library', { newBookGenre: h.name, newBookAudience: h.gender })} />
        ))}
      </div>
      {!loading && !failed && side.length > 0 && list.length === 0 && <p className="py-8 text-center text-[12px] text-fg/45">没有匹配的题材、书名或作者。</p>}
      {!!broken.length && (
        <p className="text-[11.5px] leading-relaxed text-fg/45">
          有 {broken.length} 个题材的榜单没有读到（{broken.map((h) => h.name).join('、')}），可以点「重新读取」再试。
        </p>
      )}
      <p className="text-[11.5px] leading-relaxed text-fg/35">
        在读人数只是公开榜单的热度信号，不代表作品质量、收入或竞争胜率。样本只含榜单抓取成功的分类与前 10 本书。高热度通常也伴随更强竞争，选题时仍应结合差异化切口和自己熟悉的内容。
      </p>
    </div>
  )
}

function GenreRow({ heat, rank, best, metricValue, metric, onWrite }: { heat: GenreHeat; rank: number; best: number; metricValue: number; metric: 'total' | 'average' | 'leader'; onWrite: () => void }): React.ReactNode {
  const [open, setOpen] = useState(false)
  const top = heat.books.slice(0, 3)
  return (
    <div className="rounded-xl border border-line/10 bg-panel/80 px-3 py-2.5 backdrop-blur-md">
      <div className="flex items-center gap-3">
        <span className={`w-6 shrink-0 text-center text-[13px] tabular-nums ${rank <= 3 ? 'font-semibold text-accent' : 'text-fg/40'}`}>{rank}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-3">
            <button className="truncate text-left text-[13px] text-fg/90 hover:text-accent" onClick={() => setOpen(!open)} title="看这个题材排在前面的是哪些书">
              {heat.name}
            </button>
            <span className="flex shrink-0 items-center gap-1 text-[12px] tabular-nums text-fg/60" title={`Top ${heat.books.length} 在读合计 ${formatReaders(heat.heat)}`}>
              {metric === 'total' ? <Flame size={12} className={metricValue >= best * 0.6 ? 'text-accent' : 'text-fg/30'} /> : <BarChart3 size={12} className="text-accent/70" />}
              {metric === 'total' ? 'Top10合计' : metric === 'average' ? '单书均值' : '榜首'} {formatReaders(metricValue)}
            </span>
          </div>
          <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-fg/10">
            <div className="h-full rounded-full accent-gradient" style={{ width: `${best ? Math.max(4, Math.round((metricValue / best) * 100)) : 0}%` }} />
          </div>
        </div>
        <button className="shrink-0 rounded-lg border border-accent/40 px-2.5 py-1 text-[12px] text-accent transition hover:bg-accent/10" onClick={onWrite}>
          写这个
        </button>
      </div>
      <div className="mt-1 truncate pl-9 text-[11.5px] text-fg/45">Top {heat.books.length} 合计 {formatReaders(heat.heat)} · 排名前列：{top.map((b) => b.title).join('、')}</div>
      {open && (
        <ol className="mt-2 space-y-1 pl-9 text-[12px] text-fg/60">
          {heat.books.map((b, i) => (
            <li key={i} className="flex justify-between gap-3">
              <span className="truncate">
                {i + 1}. {b.title} <span className="text-fg/35">{b.author}</span>
              </span>
              <span className="shrink-0 tabular-nums text-fg/40">在读 {formatReaders(b.readers)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

function formatReaders(value: number): string {
  if (value >= 10000) return `${(value / 10000).toFixed(2)} 亿`
  if (value >= 100) return `${value.toFixed(0)} 万`
  if (value >= 10) return `${value.toFixed(1)} 万`
  return `${value.toFixed(2)} 万`
}

function HeatStat({ label, value }: { label: string; value: string }): React.ReactNode {
  return <div className="rounded-xl border border-line/8 bg-panel/70 px-3 py-2.5"><div className="text-[10px] text-fg/35">{label}</div><div className="mt-1 text-[14px] font-semibold tabular-nums text-fg/80">{value}</div></div>
}
