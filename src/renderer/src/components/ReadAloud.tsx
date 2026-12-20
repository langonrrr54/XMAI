import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, ChevronsLeft, ChevronsRight, ExternalLink, Gauge, Pause, Play, RefreshCw, SkipBack, SkipForward, Sparkles, Square, Volume2, VolumeX } from 'lucide-react'
import { useApp } from '../store/useApp'
import type { SpeechProviderKind } from '@shared/api'
import {
  Narrator,
  RATE_LABEL,
  RATE_STEPS,
  canStartNarration,
  loadNarratorSettings,
  listNarratorVoices,
  saveNarratorSettings,
  splitText,
  type NarratorSettings,
  type NarratorStatus,
  type NarratorVoice,
  type SpokenSentence
} from '../lib/narrator'

/** 把毫秒显示成 分:秒 */
function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export interface ReadAloudController {
  /** 当前章节的句子（含空行，和正文一一对应） */
  sentences: SpokenSentence[]
  status: NarratorStatus
  /** 正在读的句子在正文中的起始位置，用来高亮 */
  activeStart: number
  /** 正在读的是第几句（从 0 开始，按"有文字的句子"计数） */
  activeIndex: number
  spokenCount: number
  elapsedMs: number
  autoNext: boolean
  hasVoice: boolean
  settings: NarratorSettings
  voices: NarratorVoice[]
  /** 修改朗读设置（语速、音量、音调、声音），朗读中修改立即生效 */
  updateSettings: (patch: Partial<NarratorSettings>) => void
  /** 试听当前的声音 */
  preview: () => void
  stopPreview: () => void
  previewing: boolean
  /** 重新读取系统里安装的语音（在 Windows 里添加了语音之后用） */
  refreshVoices: () => void
  /** 朗读整章 */
  playAll: () => void
  /** 只朗读选中的文字；offsetInText 是选中内容在整章正文中的起始位置 */
  playSelection: (text: string, offsetInText?: number) => void
  /** 从正文中某个位置开始朗读 */
  playFrom: (charOffset: number) => void
  toggle: () => void
  stop: () => void
  next: () => void
  previous: () => void
  nextParagraph: () => void
  previousParagraph: () => void
  seek: (index: number) => void
  setAutoNext: (on: boolean) => void
  /** 正在朗读的是"选中的片段"而不是整章 */
  playingSelection: boolean
  /** 当前在正文里选中的文字 */
  selectedText: string
  /** 朗读当前选中的文字 */
  playSelected: () => void
  /** 界面在选区变化时调用，告诉控制器选中了什么、从正文的哪个位置开始 */
  setSelection: (text: string, offsetInText: number) => void
  /** 是否正在使用在线语音（真人发音） */
  online: boolean
  /** 已配置好的在线语音服务和各自的音色，可以直接在朗读面板里选 */
  onlineVoices: { kind: string; label: string; voice: string; voices: { id: string; label: string }[] }[]
  /** 当前启用的是哪一家在线语音（空字符串 = Windows 自带语音） */
  activeOnlineKind: string
  /** 当前启用的在线语音用的是哪个音色 */
  activeOnlineVoice: string
  /** 直接选声音："windows:<声音名>" 用 Windows 自带语音，"<服务>:<音色>" 用在线语音 */
  chooseVoice: (value: string) => Promise<void>
  /** 打开设置页的朗读语音设置 */
  openSpeechSettings: () => void
}

/** 在线语音服务的名字（和设置页保持一致） */
const SPEECH_PROVIDER_LABELS: Record<string, string> = {
  microsoft: '微软真人语音',
  tencent: '腾讯云语音',
  volcengine: '火山引擎语音',
  openai: 'OpenAI 兼容语音'
}

/** 从朗读面板点"去接入"某家服务时记下是哪一家，设置页打开后直接显示它的填写表单 */
const SPEECH_SETUP_KEY = 'xm.speech.setup'

/**
 * 朗读的状态与操作。界面组件（控制面板、高亮正文）都通过它工作，阅读弹窗和编辑器共用这一份逻辑。
 * 章节标识变化或组件卸载时会立即停止，不留残留语音。
 */
export function useReadAloud(input: {
  text: string
  /** 章节标识：变化时停止上一章的朗读 */
  chapterKey: string
  onError: (message: string) => void
  /** 一章读完时调用；返回 true 表示已经切到下一章，不要再停止 */
  onChapterEnded?: () => boolean | void
  enabled?: boolean
}): ReadAloudController {
  const { text, chapterKey, onError, onChapterEnded, enabled = true } = input
  const narratorRef = useRef<Narrator | null>(null)
  if (!narratorRef.current) narratorRef.current = new Narrator(loadNarratorSettings())
  const narrator = narratorRef.current
  const startRequestRef = useRef(0)

  const [status, setStatus] = useState<NarratorStatus>('idle')
  const [activeStart, setActiveStart] = useState(-1)
  const [activeIndex, setActiveIndex] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  const [autoNext, setAutoNextState] = useState(() => loadNarratorSettings().autoNext)
  const [hasVoice, setHasVoice] = useState(true)
  const [settings, setSettings] = useState<NarratorSettings>(() => loadNarratorSettings())
  const [voices, setVoices] = useState<NarratorVoice[]>([])
  const [previewing, setPreviewing] = useState(false)
  const [playingSelection, setPlayingSelection] = useState(false)
  /** 在正文里选中的文字和它在整章中的起始位置（由界面在选区变化时更新） */
  const [selection, setSelectionState] = useState<{ text: string; offset: number }>({ text: '', offset: 0 })

  /** 读取系统里安装的语音。系统语音列表是异步加载的：先取一次，等它就绪后再取一次 */
  const refreshVoices = (): void => {
    setVoices(listNarratorVoices())
    void Narrator.waitForVoices().then(() => setVoices(listNarratorVoices()))
  }
  useEffect(() => {
    let cancelled = false
    const collect = (): void => {
      if (!cancelled) setVoices(listNarratorVoices())
    }
    collect()
    Narrator.waitForVoices().then(() => collect())
    return () => {
      cancelled = true
    }
  }, [])

  const sentences = useMemo(() => splitText(text).sentences, [text])
  /** 有文字的句子，朗读按它们进行 */
  const spoken = useMemo(() => sentences.filter((s) => s.text.trim()), [sentences])

  /** 当前是否使用在线语音（真人发音） */
  const [online, setOnline] = useState(false)
  /** 当前启用的是哪一家在线语音（空字符串 = Windows 自带语音） */
  const [activeOnlineKind, setActiveOnlineKind] = useState('')
  /** 已配置好密钥的在线语音服务，以及每家的音色。可以直接在朗读面板里选 */
  const [onlineVoices, setOnlineVoices] = useState<{ kind: string; label: string; voice: string; voices: { id: string; label: string }[] }[]>([])
  /** 上一次设置给引擎的声音来源，避免重复设置（重复设置会让当前这句重读一遍） */
  const onlineRef = useRef(false)
  /** 按设置里的选择，让朗读引擎使用 Windows 自带语音或在线语音。只有来源真的变了才重新设置 */
  const applySpeechSource = async (): Promise<void> => {
    const chosen = (await window.api.speech.list().catch(() => null))?.active || ''
    const useOnline = !!chosen
    setOnline(useOnline)
    setActiveOnlineKind(chosen)
    if (useOnline === onlineRef.current) return
    onlineRef.current = useOnline
    narrator.useOnlineSpeech(useOnline ? (text, rate, volume) => window.api.speech.synthesize(text, rate, volume) : null)
  }
  /** 读取已配置的在线语音服务和它们的音色，供朗读面板的声音列表使用 */
  const refreshOnlineVoices = async (): Promise<void> => {
    try {
      const list = await window.api.speech.list()
      const ready = list.providers.filter((p) => p.hasKey)
      const entries = await Promise.all(
        ready.map(async (p) => {
          const voices = await window.api.speech.voices(p.kind).catch(() => [])
          const label = SPEECH_PROVIDER_LABELS[p.kind] || p.kind
          return { kind: p.kind, label, voice: p.voice || voices[0]?.id || '', voices }
        })
      )
      setOnlineVoices(entries)
    } catch {
      setOnlineVoices([])
    }
  }
  useEffect(() => {
    void applySpeechSource()
    void refreshOnlineVoices()
  }, [narrator])
  // 每次开始播放前再确认一次声音来源：在设置页换过声音后，回来就是新声音
  useEffect(() => {
    if (status === 'playing') {
      void applySpeechSource()
      void refreshOnlineVoices()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status])

  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const onChapterEndedRef = useRef(onChapterEnded)
  onChapterEndedRef.current = onChapterEnded

  // 切换章节或关闭：立刻停止
  useEffect(() => {
    return () => narrator.stop()
  }, [chapterKey, narrator])

  useEffect(() => {
    if (!enabled) narrator.stop()
  }, [enabled, narrator])

  // 朗读过程中每秒刷新一次"已播放时间"
  useEffect(() => {
    if (status !== 'playing') return
    setElapsed(narrator.elapsed)
    const timer = window.setInterval(() => setElapsed(narrator.elapsed), 500)
    return () => window.clearInterval(timer)
  }, [status, narrator])

  // 窗口最小化或切到别的程序时系统会暂停语音，回到窗口后接着读
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === 'visible' && narrator.currentStatus === 'playing') narrator.nudge()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [narrator])

  const run = async (queue: SpokenSentence[], from: number, isSelection = false): Promise<void> => {
    const requestId = ++startRequestRef.current
    // 在线语音状态从主进程异步读取。先完成选择，再决定是否要求本机装有中文语音。
    await applySpeechSource()
    if (requestId !== startRequestRef.current) return
    if (!canStartNarration(Narrator.hasChineseVoice(), onlineRef.current)) {
      setHasVoice(false)
      onErrorRef.current('这台电脑没有可用的中文语音。请在 Windows 的"设置 → 时间和语言 → 语音"里安装中文语音后再试。')
      return
    }
    setHasVoice(true)
    setPlayingSelection(isSelection)
    narrator.play(queue, from, {
      onSentence: (sentence) => {
        setActiveStart(sentence.start)
        setActiveIndex(narrator.currentIndex + 1)
      },
      onStatus: (next) => {
        setStatus(next)
        if (next === 'idle') setActiveStart(-1)
      },
      onChapterEnded: () => {
        setActiveStart(-1)
        setPlayingSelection(false)
        // 自动连读：由界面切到下一章；界面没有接手时保持停止状态。朗读选中的片段不连读
        if (!isSelection && autoNext && onChapterEndedRef.current && onChapterEndedRef.current() === true) return
        setStatus('idle')
      },
      onError: (message) => {
        setStatus('idle')
        setActiveStart(-1)
        setPlayingSelection(false)
        onErrorRef.current(message)
      }
    })
  }

  /** 试听用的引擎和朗读用的引擎分开：试听不会打乱正在进行的朗读 */
  const previewRef = useRef<Narrator | null>(null)
  if (!previewRef.current) previewRef.current = new Narrator()
  const previewNarrator = previewRef.current
  useEffect(() => () => previewNarrator.stop(), [previewNarrator])

  const updateSettings = (patch: Partial<NarratorSettings>): void => {
    const next = { ...settings, ...patch }
    setSettings(next)
    saveNarratorSettings(next)
    narrator.applySettings(patch)
    previewNarrator.applySettings(patch)
  }

  return {
    sentences,
    status,
    activeStart,
    activeIndex,
    spokenCount: spoken.length,
    elapsedMs: elapsed,
    autoNext,
    hasVoice,
    settings,
    voices,
    updateSettings,
    preview: () => {
      // 用的是在线语音时，试听也用在线语音
      previewNarrator.useOnlineSpeech(onlineRef.current ? (text, rate, volume) => window.api.speech.synthesize(text, rate, volume) : null)
      if (!onlineRef.current && !Narrator.hasChineseVoice()) {
        onErrorRef.current('这台电脑没有可用的中文语音。请在 Windows 的"设置 → 时间和语言 → 语音"里安装中文语音后再试。')
        return
      }
      previewNarrator.applySettings(settings)
      previewNarrator.play([{ start: 0, end: 18, text: '这是当前的朗读声音，你听听是否合适。', paragraph: 0 }], 0, {
        onStatus: (s) => {
          if (s === 'idle') setPreviewing(false)
        }
      })
      setPreviewing(true)
    },
    stopPreview: () => {
      previewNarrator.stop()
      setPreviewing(false)
    },
    previewing,
    refreshVoices,
    playingSelection,
    playAll: () => { void run(spoken, 0) },
    // 朗读选中的片段：句子位置用它在原文中的位置，这样正文里仍然能高亮读到哪了
    playSelection: (selected, offsetInText = 0) => {
      void run(
        splitText(selected).sentences
          .filter((s) => s.text.trim())
          .map((s) => ({ ...s, start: s.start + offsetInText, end: s.end + offsetInText })),
        0,
        true
      )
    },
    playFrom: (offset) => {
      const at = spoken.findIndex((s) => s.end > offset)
      void run(spoken, at === -1 ? spoken.length - 1 : at)
    },
    toggle: () => {
      if (status === 'playing') narrator.pause()
      else if (status === 'paused') {
        narrator.resume()
        setStatus('playing')
      } else void run(spoken, 0)
    },
    stop: () => {
      startRequestRef.current++
      narrator.stop()
      setStatus('idle')
      setActiveStart(-1)
      setElapsed(0)
      setPlayingSelection(false)
    },
    next: () => narrator.next(),
    previous: () => narrator.previous(),
    nextParagraph: () => narrator.nextParagraph(),
    previousParagraph: () => narrator.previousParagraph(),
    seek: (index) => narrator.seek(index),
    setAutoNext: (on) => {
      setAutoNextState(on)
      saveNarratorSettings({ ...loadNarratorSettings(), autoNext: on })
    },
    selectedText: selection.text,
    setSelection: (sel: string, offsetInText: number) => setSelectionState({ text: sel, offset: offsetInText }),
    playSelected: () => {
      if (selection.text) void run(splitSelection(selection.text, selection.offset), 0, true)
    },
    online,
    onlineVoices,
    activeOnlineKind,
    activeOnlineVoice: onlineVoices.find((p) => p.kind === activeOnlineKind)?.voice || '',
    /**
     * 在朗读面板里直接选声音：
     * - 传 "windows:<声音名>"：改用 Windows 自带语音
     * - 传 "<服务>:<音色>"：改用这家在线语音的这个音色
     * - 传 "setup:<服务>"：这家还没接入，跳到设置页去填密钥
     */
    chooseVoice: async (value: string): Promise<void> => {
      // 选了一家还没接入的在线语音：去设置页，并直接打开这一家的填写表单
      if (value.startsWith('setup:')) {
        const kind = value.slice('setup:'.length)
        if (!(kind in SPEECH_PROVIDER_LABELS)) return
        try {
          window.localStorage.setItem(SPEECH_SETUP_KEY, kind)
        } catch {
          /* 存不了就直接打开设置页 */
        }
        useApp.getState().navigate('settings')
        return
      }
      if (value.startsWith('windows:')) {
        updateSettings({ voiceName: value.slice('windows:'.length) })
        if (activeOnlineKind) {
          await window.api.speech.setActive('')
          setActiveOnlineKind('')
        }
        await applySpeechSource()
        return
      }
      // 选了某家在线语音的一个音色：记住这个音色，并改用这家在线语音
      const separator = value.indexOf(':')
      const kind = value.slice(0, separator)
      const voice = value.slice(separator + 1)
      if (!(kind in SPEECH_PROVIDER_LABELS)) return
      await window.api.speech.save({ kind: kind as SpeechProviderKind, voice })
      await window.api.speech.setActive(kind as SpeechProviderKind)
      setActiveOnlineKind(kind)
      await refreshOnlineVoices()
      await applySpeechSource()
    },
    openSpeechSettings: () => useApp.getState().navigate('settings')
  }
}

/** 把选中的文字切成句子，并把位置换算成它在整章正文中的位置 */
function splitSelection(selected: string, offset: number): SpokenSentence[] {
  return splitText(selected)
    .sentences.filter((s) => s.text.trim())
    .map((s) => ({ ...s, start: s.start + offset, end: s.end + offset }))
}

/**
 * 朗读控制面板：播放控制、上一句/下一句、上一段/下一段、语速、音量、音调、声音、试听、自动连读、进度条。
 * 可收起：收起后只留一行最基本的控制。
 */
export function ReadAloudPanel({
  controller,
  collapsed,
  onToggleCollapsed
}: {
  controller: ReadAloudController
  collapsed: boolean
  onToggleCollapsed: () => void
}): React.ReactNode {
  const { settings, voices, updateSettings, preview, stopPreview, previewing, refreshVoices } = controller
  const activeOnlineKind = controller.activeOnlineKind
  const { status, activeIndex, spokenCount, elapsedMs, autoNext, setAutoNext } = controller
  const selectedVoice = voices.some((v) => v.name === settings.voiceName) ? settings.voiceName : voices[0]?.name || ''
  // 朗读选中的片段时进度条没有意义（句子不属于整章），所以只在朗读整章时显示它
  const showProgress = !controller.playingSelection

  return (
    <div className="select-none border-b border-line/6 bg-panel2/60 px-4 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Volume2 size={15} className="shrink-0 text-accent/80" />
        <div className="flex shrink-0 items-center gap-1">
          <button className="btn-ghost btn-sm !px-1.5" title="上一段" disabled={status === 'idle' || spokenCount === 0} onClick={() => controller.previousParagraph()}>
            <ChevronsLeft size={13} />
          </button>
          <button className="btn-ghost btn-sm !px-1.5" title="上一句" disabled={status === 'idle' || spokenCount === 0} onClick={() => controller.previous()}>
            <SkipBack size={13} />
          </button>
          <button className="btn-primary btn-sm !px-2.5" disabled={spokenCount === 0} onClick={() => controller.toggle()}>
            {status === 'playing' ? <Pause size={13} /> : <Play size={13} />}
            {status === 'playing' ? '暂停' : status === 'paused' ? '继续' : '播放'}
          </button>
          <button className="btn-ghost btn-sm !px-1.5" title="停止" disabled={status === 'idle'} onClick={() => controller.stop()}>
            <Square size={12} />
          </button>
          <button className="btn-ghost btn-sm !px-1.5" title="下一句" disabled={status === 'idle' || spokenCount === 0} onClick={() => controller.next()}>
            <SkipForward size={13} />
          </button>
          <button className="btn-ghost btn-sm !px-1.5" title="下一段" disabled={status === 'idle' || spokenCount === 0} onClick={() => controller.nextParagraph()}>
            <ChevronsRight size={13} />
          </button>
        </div>

        {/* 进度：可拖动。拖动后从对应的那一句开始读 */}
        <div className="flex min-w-[160px] flex-1 items-center gap-2">
          <span className="shrink-0 text-[11px] tabular-nums text-fg/45" title="已播放时间">
            {clock(elapsedMs)}
          </span>
          {showProgress ? (
            <>
              <input
                type="range"
                className="min-w-[80px] flex-1 accent-[var(--color-accent)]"
                min={0}
                max={spokenCount}
                value={Math.min(activeIndex, spokenCount)}
                disabled={status === 'idle' || spokenCount < 2}
                onChange={(e) => controller.seek(Number(e.target.value))}
                aria-label="朗读进度"
              />
              <span className="shrink-0 text-[11px] tabular-nums text-fg/45">
                {activeIndex} / {spokenCount} 句
              </span>
            </>
          ) : (
            // 朗读选中的片段时句子不属于整章，没有"第几句"可显示，只说明在读什么
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-fg/45">正在朗读选中的片段</span>
          )}
        </div>

        <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11.5px] text-fg/60" title="读完本章后自动朗读下一章">
          <input type="checkbox" className="accent-[var(--color-accent)]" checked={autoNext} onChange={(e) => setAutoNext(e.target.checked)} />
          自动连读
        </label>
          <button className="btn-ghost btn-sm !px-1.5" title={collapsed ? '展开朗读设置' : '收起朗读设置'} onClick={onToggleCollapsed}>
            {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          </button>
        </div>

        {/* 选中了文字：可以只朗读选中的部分 */}
        {controller.selectedText && status === 'idle' && (
          <div className="mt-2 flex items-center gap-2 rounded-lg border border-accent/20 bg-accent/[0.05] px-3 py-1.5 text-[12px] text-fg/70">
            <span className="min-w-0 flex-1 truncate">已选中：{controller.selectedText}</span>
            <button className="btn-primary btn-sm" onClick={() => controller.playSelected()}>
              <Play size={12} /> 朗读选中
            </button>
          </div>
        )}

      {!collapsed && (
        <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line/5 pt-2">
          <label className="flex items-center gap-1.5 text-[11.5px] text-fg/60">
            <Gauge size={12} /> 语速
            <select
              className="input !w-auto !py-0.5 text-[12px]"
              value={RATE_STEPS.indexOf(settings.rate)}
              onChange={(e) => updateSettings({ rate: RATE_STEPS[Number(e.target.value)] ?? 1 })}
              aria-label="朗读语速"
            >
              {RATE_STEPS.map((r, i) => (
                <option key={r} value={i}>
                  {RATE_LABEL[i]}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-[11.5px] text-fg/60" title="音量">
            {settings.volume === 0 ? <VolumeX size={12} /> : <Volume2 size={12} />}
            音量
            <input
              type="range"
              className="w-20 accent-[var(--color-accent)]"
              min={0}
              max={100}
              value={Math.round(settings.volume * 100)}
              onChange={(e) => updateSettings({ volume: Number(e.target.value) / 100 })}
              aria-label="朗读音量"
            />
          </label>
          <label className="flex items-center gap-1.5 text-[11.5px] text-fg/60" title="音调">
            音调
            <input
              type="range"
              className="w-16 accent-[var(--color-accent)]"
              min={50}
              max={200}
              value={Math.round(settings.pitch * 100)}
              onChange={(e) => updateSettings({ pitch: Number(e.target.value) / 100 })}
              aria-label="朗读音调"
            />
          </label>
          <label className="flex items-center gap-1.5 text-[11.5px] text-fg/60">
            声音
            <select
              className="input !w-auto !py-0.5 text-[12px]"
              // Windows 自带语音和在线语音共用一个下拉框：用前缀区分选的是哪一种
              value={controller.online ? `${activeOnlineKind}:${controller.activeOnlineVoice}` : `windows:${selectedVoice}`}
              onChange={(e) => void controller.chooseVoice(e.target.value)}
              aria-label="朗读声音"
            >
              <optgroup label="Windows 自带语音">
                {voices.length === 0 && <option value="windows:">无可用语音</option>}
                {voices.map((v) => (
                  <option key={v.name} value={`windows:${v.name}`}>
                    {v.label}
                  </option>
                ))}
              </optgroup>
              {controller.onlineVoices.map((p) => (
                <optgroup key={p.kind} label={p.label}>
                  {p.voices.map((v) => (
                    <option key={v.id} value={`${p.kind}:${v.id}`}>
                      {v.label}
                    </option>
                  ))}
                </optgroup>
              ))}
              {/* 还没接入的在线语音也列出来：选中哪一家就直接去设置页填密钥，让人知道这里还能接别的声音 */}
              <optgroup label="真人发音（需先接入）">
                {Object.entries(SPEECH_PROVIDER_LABELS)
                  .filter(([kind]) => !controller.onlineVoices.some((p) => p.kind === kind))
                  .map(([kind, label]) => (
                    <option key={kind} value={`setup:${kind}`}>
                      {label} · 点击去接入
                    </option>
                  ))}
              </optgroup>
            </select>
          </label>
          <button className="btn-ghost btn-sm" disabled={!voices.length && !controller.online} onClick={() => (previewing ? stopPreview() : preview())}>
            {previewing ? <Square size={12} /> : <Play size={12} />} {previewing ? '停止试听' : '试听'}
          </button>
          <span className="text-[11px] text-fg/30">
            {controller.online ? '正在使用真人发音（在线语音）' : '使用 Windows 自带的语音，不联网'}
          </span>
          <button
            className="btn-ghost btn-sm !px-1.5 text-[11px] text-fg/50"
            title="接入微软、火山引擎、腾讯云等在线语音，使用更接近真人的声音（需要在设置里填写该服务的密钥）"
            onClick={controller.openSpeechSettings}
          >
            <Sparkles size={11} /> 真人发音设置
          </button>
          {!controller.online && (
            <>
              <button
                className="btn-ghost btn-sm !px-1.5 text-[11px] text-fg/50"
                title="声音来自 Windows。想要更多或更自然的声音：在 Windows 的「设置 → 时间和语言 → 语言和区域 → 中文(简体) → 语言选项」里添加语音（免费），添加后重启软件即可。点击这里打开设置。"
                onClick={() => void window.api.app.openSpeechSettings()}
              >
                <ExternalLink size={11} /> 获取更多声音
              </button>
              <button
                className="btn-ghost btn-sm !px-1.5 text-[11px] text-fg/50"
                title="重新读取系统里已安装的语音（添加语音后如果列表没有更新，点这里）"
                onClick={() => refreshVoices()}
              >
                <RefreshCw size={11} /> 刷新
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** 高亮用的样式：正在读的那一句 */
export const ACTIVE_SENTENCE_CLASS = 'rounded-sm bg-accent/30 text-fg shadow-[0_0_0_2px_var(--color-accent)]'

/** 把带位置信息的句子列表渲染成正文，正在读的句子高亮。用于阅读弹窗 */
export function ReadAloudText({ controller }: { controller: ReadAloudController }): React.ReactNode {
  const { sentences, activeStart } = controller
  if (!sentences.length) return <p className="text-fg/40">（本章还没有正文）</p>
  return (
    <div className="select-text whitespace-pre-wrap font-serif-cn text-[15px] leading-[2.05] text-fg/90">
      {sentences.map((s) => (
        <span key={s.start} data-sentence-at={s.start} className={`${s.start === activeStart ? ACTIVE_SENTENCE_CLASS : ''} transition-colors duration-150`}>
          {s.text}
        </span>
      ))}
    </div>
  )
}

export { saveNarratorSettings, loadNarratorSettings }
export type { NarratorSettings }
