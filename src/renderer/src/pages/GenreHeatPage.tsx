import { useEffect, useState } from 'react'
import { Flame, Loader2, RefreshCw } from 'lucide-react'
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
  const list = side.filter((h) => !h.error)
  const best = list.reduce((max, h) => Math.max(max, h.heat), 0)
  const broken = side.filter((h) => h.error)
  const when = report ? new Date(report.at) : null

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 px-8 py-7">
      <div>
        <h1 className="text-[20px] font-semibold text-fg">题材热度</h1>
        <p className="mt-1 text-[12.5px] leading-relaxed text-fg/50">
          来自番茄小说的排行榜，按题材分榜统计。一种题材的热度，是它榜单前 10 本书的在读人数加起来，人数越多说明现在读的人越多。
          {report?.until ? ` 榜单${report.until}。` : ''}
          {when ? ` 读取于 ${when.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}。` : ''}
        </p>
      </div>

      <div className="flex items-center justify-between gap-3">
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

      {loading && !list.length && (
        <div className="flex items-center justify-center gap-2 py-16 text-[13px] text-fg/50">
          <Loader2 size={16} className="animate-spin text-accent" />
          正在打开番茄的题材排行榜，需要两三分钟…
        </div>
      )}
      {failed && <p className="py-10 text-center text-[13px] text-danger">{failed}</p>}
      {!loading && !failed && !list.length && (
        <p className="py-10 text-center text-[13px] text-fg/50">没有读到番茄的排行榜，请检查网络后点「重新读取」。</p>
      )}

      <div className="space-y-1.5">
        {list.map((h, index) => (
          <GenreRow key={`${h.gender}-${h.id}`} heat={h} rank={index + 1} best={best} onWrite={() => navigate('library', { newBookGenre: h.genre, newBookAudience: h.gender })} />
        ))}
      </div>
      {!!broken.length && (
        <p className="text-[11.5px] leading-relaxed text-fg/45">
          有 {broken.length} 个题材的榜单没有读到（{broken.map((h) => h.name).join('、')}），可以点「重新读取」再试。
        </p>
      )}
      <p className="text-[11.5px] leading-relaxed text-fg/35">
        热度高说明这个题材现在读的人多，同时也意味着写的人多、竞争更激烈。榜单每天都在变，选题时结合自己熟悉和喜欢写的方向来定。
      </p>
    </div>
  )
}

function GenreRow({ heat, rank, best, onWrite }: { heat: GenreHeat; rank: number; best: number; onWrite: () => void }): React.ReactNode {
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
            <span className="flex shrink-0 items-center gap-1 text-[12px] tabular-nums text-fg/60">
              <Flame size={12} className={heat.heat >= best * 0.6 ? 'text-accent' : 'text-fg/30'} />
              在读 {heat.heat >= 10000 ? `${(heat.heat / 10000).toFixed(2)} 亿` : `${heat.heat} 万`} 人次
            </span>
          </div>
          <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-fg/10">
            <div className="h-full rounded-full accent-gradient" style={{ width: `${best ? Math.max(4, Math.round((heat.heat / best) * 100)) : 0}%` }} />
          </div>
        </div>
        <button className="shrink-0 rounded-lg border border-accent/40 px-2.5 py-1 text-[12px] text-accent transition hover:bg-accent/10" onClick={onWrite}>
          写这个
        </button>
      </div>
      <div className="mt-1 truncate pl-9 text-[11.5px] text-fg/45">排在前面的：{top.map((b) => b.title).join('、')}</div>
      {open && (
        <ol className="mt-2 space-y-1 pl-9 text-[12px] text-fg/60">
          {heat.books.map((b, i) => (
            <li key={i} className="flex justify-between gap-3">
              <span className="truncate">
                {i + 1}. {b.title} <span className="text-fg/35">{b.author}</span>
              </span>
              <span className="shrink-0 tabular-nums text-fg/40">在读 {b.readers} 万</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
