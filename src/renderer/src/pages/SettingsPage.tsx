import { useEffect, useRef, useState } from 'react'
import { ExternalLink, FolderOpen, HardDrive, Palette, Wand2 } from 'lucide-react'
import type { AppSettings } from '@shared/types'
import { useApp } from '../store/useApp'
import { Field, Spinner } from '../components/ui'
import ProviderManager from '../components/ProviderManager'
import SpeechSettings from '../components/SpeechSettings'
import UpdatePanel from '../components/UpdatePanel'
import { ACCENTS, THEMES, applyThemeToDom } from '../lib/theme'

/** 把字节数显示成用户看得懂的大小，例如 "12.3 GB"、"860 MB" */
function formatSize(bytes: number): string {
  const n = Math.max(0, bytes || 0)
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export default function SettingsPage(): React.ReactNode {
  const settings = useApp((s) => s.settings)
  const setSettings = useApp((s) => s.setSettings)
  const toast = useApp((s) => s.toast)

  const [draft, setDraft] = useState<AppSettings | null>(settings)
  /** 自动保存的编号：连着改了好几次时，只认最后一次的结果，避免旧的把新的盖回去 */
  const saveSeq = useRef(0)
  const [info, setInfo] = useState<{
    version: string
    dataDir: string
    dbPath: string
    customDataDir?: boolean
    defaultDataDir?: string
    platform: string
    arch: string
    platformLabel: string
    electron: string
  } | null>(null)
  /** 更改数据目录后需要重启软件才生效，这里记下提示 */
  const [dataDirNotice, setDataDirNotice] = useState('')
  const [dataDirBusy, setDataDirBusy] = useState(false)
  /** 用户输入或选择的新位置 */
  const [newDataDir, setNewDataDir] = useState('')
  /** 书库目前占用的空间 */
  const [librarySize, setLibrarySize] = useState(0)
  /** 新位置所在盘的剩余空间（输入的路径还找不到盘时为 -1） */
  const [targetFree, setTargetFree] = useState(-1)

  useEffect(() => {
    if (settings) setDraft(settings)
  }, [settings])

  useEffect(() => {
    void window.api.app.info().then((i) => {
      setInfo(i)
      setNewDataDir(i.dataDir || '')
    })
    void window.api.app.dataDirSize().then(setLibrarySize).catch(() => setLibrarySize(0))
  }, [])

  /** 输入的位置变了：查一下那个盘还剩多少空间，放不下时提前告诉用户 */
  useEffect(() => {
    const letter = /^([a-zA-Z]):/.exec(newDataDir.trim())
    if (!letter) {
      setTargetFree(-1)
      return
    }
    let cancelled = false
    void window.api.app
      .listDrives()
      .then((list) => {
        if (cancelled) return
        const drive = list.find((d) => d.letter === `${letter[1].toUpperCase()}:`)
        setTargetFree(drive ? drive.free : -1)
      })
      .catch(() => {
        if (!cancelled) setTargetFree(-1)
      })
    return () => {
      cancelled = true
    }
  }, [newDataDir])

  /** 点「浏览…」：打开文件夹选择框，选中后把路径填进输入框 */
  const browseDataDir = async (): Promise<void> => {
    const picked = await window.api.app.pickFolder(info?.dataDir)
    if (picked) setNewDataDir(picked)
  }

  /** 把书库移到输入框里的位置：书库整体复制过去，原来的数据保留，重启后生效 */
  const moveToFolder = async (): Promise<void> => {
    const target = newDataDir.trim()
    if (!target) {
      toast('error', '请先输入或选择一个新的位置')
      return
    }
    if (info && target.replace(/[\\/]+$/, '').toLowerCase() === (info.dataDir || '').replace(/[\\/]+$/, '').toLowerCase()) {
      toast('info', '书库已经在这个位置了')
      return
    }
    if (librarySize > 0 && targetFree >= 0 && targetFree < librarySize) {
      toast('error', `那个盘的剩余空间不够（书库需要 ${formatSize(librarySize)}，该盘只剩 ${formatSize(targetFree)}）`)
      return
    }
    const ok = window.confirm(`把书库移到下面这个位置？\n\n${target}\n\n书库会整体复制过去，原来的数据保留不删除。\n\n移动后需要重启软件才生效。`)
    if (!ok) return
    setDataDirBusy(true)
    try {
      const result = await window.api.app.moveDataDirTo(target)
      setDataDirNotice(`书库已复制到：${result.dataDir}\n请重启软件，之后将使用这个位置。`)
      setInfo((prev) => (prev ? { ...prev, dataDir: result.dataDir, dbPath: `${result.dataDir}\\xiongmao.db`, customDataDir: true } : prev))
      setNewDataDir(result.dataDir)
      toast('success', '书库已复制到新位置，重启软件后生效')
    } catch (err) {
      toast('error', `移动失败：${(err as Error).message}`)
    } finally {
      setDataDirBusy(false)
    }
  }

  /** 恢复默认的数据目录位置（不移动、不删除任何数据） */
  const restoreDataDir = async (): Promise<void> => {
    setDataDirBusy(true)
    try {
      const result = await window.api.app.resetDataDir()
      if (!result) return
      setDataDirNotice(`已恢复为默认位置：${result.dataDir}\n请重启软件。`)
      setInfo((prev) => (prev ? { ...prev, dataDir: result.dataDir, dbPath: `${result.dataDir}\\xiongmao.db`, customDataDir: false } : prev))
      setNewDataDir(result.dataDir)
      toast('success', '已恢复默认位置，重启软件后生效')
    } catch (err) {
      toast('error', `恢复失败：${(err as Error).message}`)
    } finally {
      setDataDirBusy(false)
    }
  }

  if (!draft) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-mist-400">
        <Spinner /> 加载设置…
      </div>
    )
  }

  /**
   * 改了就存：不需要再点「保存」按钮。
   * 连改几次时只认最后一次结果，避免先发后到的旧结果把新改的盖回去
   */
  const persist = (next: AppSettings): void => {
    setDraft(next)
    const seq = ++saveSeq.current
    void window.api.settings
      .save({ writing: next.writing, fanqie: next.fanqie, ui: next.ui })
      .then((saved) => {
        if (seq !== saveSeq.current) return
        setSettings(saved)
      })
      .catch((err) => toast('error', `保存失败：${(err as Error).message}`))
  }

  /** 外观切换：马上生效，同时保存 */
  const applyUi = (patch: Partial<AppSettings['ui']>): void => {
    const next = { ...draft.ui, ...patch }
    applyThemeToDom(next.theme, next.accent)
    persist({ ...draft, ui: next })
  }

  return (
    <div className="mx-auto max-w-[960px] px-8 py-7">
      <div className="flex items-end justify-between">
        <div>
          <h1 className="font-serif-cn text-[24px] font-semibold tracking-wide text-fg">设置</h1>
          <p className="mt-1.5 text-[12.5px] text-mist-400">供应商配置、写作策略、番茄后台与本地数据 · 改动立即生效并自动保存</p>
        </div>
      </div>

      {/* 供应商：多套配置，独立保存/切换 */}
      <ProviderManager onSettings={setSettings} />

      {/* 外观：紧凑排（主题和主题色各一栏），不占太多高度 */}
      <section className="panel mt-4 p-4">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Palette size={15} className="text-accent/80" />
          <div className="section-title">外观</div>
          <span className="text-[10.5px] text-fg/25">切换后立即生效并自动保存</span>
        </div>
        <div className="grid gap-x-5 gap-y-3 md:grid-cols-2">
          <div>
            <div className="mb-1.5 text-[11.5px] font-medium text-mist-400">主题</div>
            <div className="grid grid-cols-3 gap-1.5">
              {THEMES.map((t) => {
                const active = draft.ui.theme === t.key
                return (
                  <button
                    key={t.key}
                    title={t.desc}
                    onClick={() => applyUi({ theme: t.key })}
                    className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 text-left transition ${
                      active ? 'border-accent/60 bg-accent/[0.07]' : 'border-line/8 bg-fg/[0.02] hover:border-line/20'
                    }`}
                  >
                    <span
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] border ${t.dark ? 'border-white/15' : 'border-black/12'}`}
                      style={{ backgroundColor: t.preview }}
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                    </span>
                    <span className={`truncate text-[12px] ${active ? 'text-accent' : 'text-fg/75'}`}>{t.label}</span>
                  </button>
                )
              })}
            </div>
          </div>
          <div>
            <div className="mb-1.5 text-[11.5px] font-medium text-mist-400">主题色</div>
            <div className="flex flex-wrap gap-1.5">
              {ACCENTS.map((a) => {
                const active = draft.ui.accent === a.key
                return (
                  <button
                    key={a.key}
                    title={a.label}
                    onClick={() => applyUi({ accent: a.key })}
                    className={`flex items-center gap-1.5 rounded-lg border px-2 py-1.5 transition ${
                      active ? 'border-accent/60 bg-accent/[0.07]' : 'border-line/8 bg-fg/[0.02] hover:border-line/20'
                    }`}
                  >
                    <span className="h-4 w-4 rounded-full" style={{ backgroundColor: a.color }} />
                    <span className={`text-[11px] ${active ? 'text-accent' : 'text-fg/55'}`}>{a.label}</span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </section>

      {/* 写作策略 */}
      <section className="panel mt-4 p-5">
        <div className="mb-4 flex items-center gap-2">
          <Wand2 size={15} className="text-accent/80" />
          <div className="section-title">写作策略</div>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="写作记忆" hint="决定 AI 写每一章时记住多少前文。保持「自动」即可，书越长软件会自动记得越多">
            <div className="flex items-center gap-3">
              <select
                className="input w-40"
                value={draft.writing.contextBudget > 0 ? 'manual' : 'auto'}
                onChange={(e) =>
                  persist({ ...draft, writing: { ...draft.writing, contextBudget: e.target.value === 'auto' ? 0 : 32000 } })
                }
              >
                <option value="auto">自动（推荐）</option>
                <option value="manual">手动设置</option>
              </select>
              {draft.writing.contextBudget > 0 && (
                <input
                  type="number"
                  step={1000}
                  min={6000}
                  className="input w-32"
                  value={draft.writing.contextBudget}
                  onChange={(e) => persist({ ...draft, writing: { ...draft.writing, contextBudget: Number(e.target.value) } })}
                />
              )}
            </div>
          </Field>
          <div className="flex flex-col justify-center gap-2 pt-5">
            <label className="flex items-center gap-2 text-[12.5px] text-fg/65">
              <input
                type="checkbox"
                className="accent-[var(--color-accent)]"
                checked={draft.writing.autoReview}
                onChange={(e) => persist({ ...draft, writing: { ...draft.writing, autoReview: e.target.checked } })}
              />
              每章自动审校（严重冲突时自动修稿）
            </label>
            <label className="flex items-center gap-2 text-[12.5px] text-fg/65">
              <input
                type="checkbox"
                className="accent-[var(--color-accent)]"
                checked={draft.writing.consistencyCheck}
                onChange={(e) => persist({ ...draft, writing: { ...draft.writing, consistencyCheck: e.target.checked } })}
              />
              每章写入记忆库（摘要 / 状态 / 伏笔）
            </label>
            <label className="flex items-center gap-2 text-[12.5px] text-fg/65" title="写完后自动把 AI 腔改掉：模板化的描写、替读者总结的句子、整齐划一的句式等。只改表达，不改情节；原稿会备份，可以在章节列表里恢复。每章会多一次模型请求。">
              <input
                type="checkbox"
                className="accent-[var(--color-accent)]"
                checked={draft.writing.autoDeAi !== false}
                onChange={(e) => persist({ ...draft, writing: { ...draft.writing, autoDeAi: e.target.checked } })}
              />
              写完后自动去 AI 味（让正文更像真人写的）
            </label>
          </div>
        </div>
      </section>

      <SpeechSettings />

      {/* 番茄后台 */}
      <section className="panel mt-4 p-5">
        <div className="mb-4 flex items-center gap-2">
          <ExternalLink size={15} className="text-accent/80" />
          <div className="section-title">番茄后台</div>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="作者笔名" hint="发布时使用。需要和番茄后台注册的笔名完全一致。">
            <input
              className="input"
              value={draft.fanqie.penName || ''}
              onChange={(e) => persist({ ...draft, fanqie: { ...draft.fanqie, penName: e.target.value } })}
              placeholder="填写你在番茄的笔名"
            />
          </Field>
          <Field label="作家后台地址">
            <input
              className="input font-mono text-[12px]"
              value={draft.fanqie.writerUrl}
              onChange={(e) => persist({ ...draft, fanqie: { ...draft.fanqie, writerUrl: e.target.value } })}
            />
          </Field>
          <Field label="发布间隔（毫秒）" hint="太频繁可能触发风控">
            <input
              type="number"
              className="input"
              value={draft.fanqie.publishDelayMs}
              onChange={(e) => persist({ ...draft, fanqie: { ...draft.fanqie, publishDelayMs: Number(e.target.value) } })}
            />
          </Field>
        </div>
        <div className="mt-3 flex flex-col gap-2">
          <label className="flex items-center gap-2 text-[12.5px] text-fg/65">
            <input
              type="checkbox"
              className="accent-[var(--color-accent)]"
              checked={draft.fanqie.useApiReplay}
              onChange={(e) => persist({ ...draft, fanqie: { ...draft.fanqie, useApiReplay: e.target.checked } })}
            />
            优先使用接口回放直发
          </label>
          <label className="flex items-center gap-2 text-[12.5px] text-fg/65">
            <input
              type="checkbox"
              className="accent-[var(--color-accent)]"
              checked={draft.fanqie.autoPublish}
              onChange={(e) => persist({ ...draft, fanqie: { ...draft.fanqie, autoPublish: e.target.checked } })}
            />
            页面自动化模式下自动点击「发布」按钮
          </label>
        </div>
      </section>

      {/* 本地数据 */}
      <section className="panel mt-4 p-5">
        <div className="mb-3 flex items-center gap-2">
          <FolderOpen size={15} className="text-accent/80" />
          <div className="section-title">本地数据与运行环境</div>
        </div>
        <div className="space-y-1.5 text-[11.5px] leading-relaxed text-fg/40">
          <div>
            系统：<span className="text-fg/65">{info?.platformLabel || '—'}</span>
            {info?.electron ? <span className="text-fg/30"> · Electron {info.electron}</span> : null}
            <span className="text-fg/30"> · 版本 {info?.version}</span>
          </div>
          <div>
            数据目录：
            <span className="font-mono text-fg/60">{info?.dataDir || '—'}</span>
            {info?.customDataDir && <span className="ml-1.5 text-[10.5px] text-accent/80">（已更改位置）</span>}
          </div>
          <div>
            数据库：<span className="font-mono text-fg/60">{info?.dbPath || '—'}</span>
          </div>
          <p className="pt-0.5 text-[10.5px] text-fg/25">
            书库、封面、备份和导出文件都保存在数据目录里，目前占用 {formatSize(librarySize)}。空间不够时，可以把它移到别的位置。
          </p>
          <div className="flex items-center gap-2 pt-1">
            <input
              className="input min-w-0 flex-1 font-mono text-[12px]"
              value={newDataDir}
              onChange={(e) => setNewDataDir(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void moveToFolder()
              }}
              placeholder="输入新的数据目录，例如 D:\熊喵AI写作"
              spellCheck={false}
              aria-label="数据目录"
            />
            <button className="btn-ghost btn-sm shrink-0" disabled={dataDirBusy} onClick={() => void browseDataDir()}>
              浏览…
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button className="btn-primary btn-sm" disabled={dataDirBusy || !newDataDir.trim()} onClick={() => void moveToFolder()}>
              {dataDirBusy ? <Spinner className="!h-3 !w-3" /> : <HardDrive size={12} />} 移动书库
            </button>
            <span className="text-[10.5px] text-fg/30">
              {targetFree >= 0
                ? `该位置所在盘剩余 ${formatSize(targetFree)}`
                : '输入路径，或点「浏览…」选择一个文件夹。书库会整体复制过去，原来的数据保留。'}
            </span>
          </div>
          {dataDirNotice && (
            <div className="mt-2 whitespace-pre-line rounded-lg border border-accent/25 bg-accent/[0.05] px-3 py-2 text-[11.5px] leading-relaxed text-fg/75">
              {dataDirNotice}
            </div>
          )}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button className="btn-ghost btn-sm" onClick={() => void window.api.app.openDataDir()}>
            <FolderOpen size={12} /> 打开数据目录
          </button>
          {info?.customDataDir && (
            <button className="btn-ghost btn-sm" disabled={dataDirBusy} onClick={() => void restoreDataDir()}>
              恢复默认位置
            </button>
          )}
        </div>
      </section>

      <UpdatePanel />

      <div className="h-8" />
    </div>
  )
}
